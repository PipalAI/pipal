import type { Api, AssistantMessage, Model, StreamOptions } from '@earendil-works/pi-ai';
import type { Provider } from '@earendil-works/pi-ai/models';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { defineExtension, GenerationTask, hook, LiveDoc, type ConversationId, type Tx } from '@earendil-works/pi-durable';
import { hostedSearchExtensionName, publicWebSearchTool } from './contracts.ts';
import { hostedSearchAdapter } from './hosted-search-capabilities.ts';
import { withSearchMetadata } from './search-metadata.ts';
import { record } from './hosted-search-adapter.ts';

function isNotFallbackSearch(value: unknown) {
  const tool = record(value);
  // Responses names functions directly, Chat Completions nests their definitions.
  return tool.type !== 'function' || (tool.name ?? record(tool.function).name) !== publicWebSearchTool;
}

function withoutFallbackDeclarations(input: readonly unknown[]) {
  // Newer Responses models declare functions in the transcript. Filter every
  // declaration batch, leaving past function calls and their results intact.
  return input.flatMap(value => {
    const item = record(value);
    if ((item.type !== 'additional_tools' && item.type !== 'tool_search_output') || !Array.isArray(item.tools)) return [value];
    const tools = item.tools.filter(isNotFallbackSearch);
    if (tools.length === item.tools.length) return [value];
    // A tool search output must still answer its matching call, even if empty.
    if (!tools.length && item.type === 'additional_tools') return [];
    return [{ ...item, tools }];
  });
}

export function hostedSearchPayload(payload: unknown, model: Model<Api>) {
  const Adapter = hostedSearchAdapter(model);
  if (!Adapter) return payload;
  const body = record(payload);
  // Pi's additional_tools models can require a function outside body.tools.
  if (body.tool_choice != null && body.tool_choice !== 'auto') return payload;
  const tools = new Adapter().toolsWithSearch(body, Array.isArray(body.tools) ? body.tools : []);
  if (!tools) return payload;
  return {
    ...body, tools: tools.filter(isNotFallbackSearch),
    ...(Array.isArray(body.input) && { input: withoutFallbackDeclarations(body.input) })
  };
}

export function createHostedSearchExtension(hasFallback = false) {
  return defineExtension({
    name: hostedSearchExtensionName,
    hooks: [hook(GenerationTask, {
      async beforeProviderRequest({ payload, model }, api, ctx) {
        const next = hostedSearchPayload(payload, model);
        // Pi validates calls against saved declarations. Remember the actual
        // route for this generation so a stale call cannot send a query to Exa.
        if (hasFallback && next !== payload) await api.memo(hostedSearchExtensionName, true, ctx);
        return { payload: next };
      }
    })]
  });
}

export async function checkSearchFallback(tx: Tx, id: ConversationId) {
  const { run } = await tx.doc(LiveDoc, id);
  if (run && (await tx.task(run.taskId))?.memos?.[hostedSearchExtensionName]) {
    throw new Error('Use the provider’s built-in web search for this request.');
  }
}

export function withHostedSearch<A extends Api>(provider: Provider<A>): Provider<A> {
  return {
    ...provider,
    stream(model, context, options) {
      return streamWithSearch(model, options, request => provider.stream(model, context, request));
    },
    streamSimple(model, context, options) {
      return streamWithSearch(model, options, request => provider.streamSimple(model, context, request));
    }
  };
}

function streamWithSearch<T extends StreamOptions>(
  model: Model<Api>, options: T | undefined, start: (options: T | undefined) => AssistantMessageEventStream
): AssistantMessageEventStream {
  const Adapter = hostedSearchAdapter(model);
  if (!Adapter) return start(options);
  const search = new Adapter();
  const output = new AssistantMessageEventStream();
  let latest: AssistantMessage | undefined;
  // Pi Durable publishes partials only for nonempty content. An empty text block on this
  // transient update wakes its existing watcher even when the model has yet to write text.
  // It never enters a successful response or changes the provider's content indices.
  const publish = () => {
    if (!latest) return;
    // Appending another text block after existing text would add a newline to an aborted reply.
    const index = latest.content.findLastIndex(block => block.type === 'text');
    if (index >= 0) {
      output.push({ type: 'text_delta', contentIndex: index, delta: '', partial: withSearchMetadata(latest, search.metadata) });
      return;
    }
    const contentIndex = latest.content.length;
    const partial = withSearchMetadata({
      ...latest, content: [...latest.content, { type: 'text', text: '' }]
    }, search.metadata);
    output.push({ type: 'text_start', contentIndex, partial });
    output.push({ type: 'text_end', contentIndex, content: '', partial });
  };

  const source = start({
    ...options,
    async onProviderStreamEvent(event, model) {
      if (options?.onProviderStreamEvent) await options.onProviderStreamEvent(event, model);
      // An annotation can be the last event before Stop. Wake Pi even if no more text arrives.
      const { searches, sources } = search.metadata;
      search.observe(event);
      if (search.metadata.searches !== searches || search.metadata.sources !== sources) publish();
    }
  } as T);

  // The provider handles transport errors as terminal events (including failures before start).
  async function forward() {
    for await (const event of source) {
      if (event.type === 'done') {
        output.push({ ...event, message: withSearchMetadata(event.message, search.metadata) });
      } else if (event.type === 'error') {
        output.push({ ...event, error: withSearchMetadata(event.error, search.metadata) });
      } else {
        latest = event.partial;
        const partial = withSearchMetadata(latest, search.metadata);
        output.push(partial === latest ? event : { ...event, partial });
        // Lazy providers may have already delivered the first hosted event to the callback.
        if (event.type === 'start' && (search.metadata.searches?.length || search.metadata.sources?.length)) publish();
      }
    }
    output.end();
  }
  void forward();
  return output;
}
