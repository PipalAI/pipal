import type { Api, AssistantMessage, Model, StreamOptions } from '@earendil-works/pi-ai';
import type { Provider } from '@earendil-works/pi-ai/models';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { defineExtension, GenerationTask, hook } from '@earendil-works/pi-durable';
import { Chat } from './view.ts';
import { hostedSearchExtensionName, type Profile } from './contracts.ts';
import { hostedSearchAdapter } from './hosted-search-capabilities.ts';
import { withSearchMetadata } from './search-metadata.ts';
import { record } from './hosted-search-adapter.ts';

export function hostedSearchPayload(payload: unknown, model: Model<Api>) {
  const Adapter = hostedSearchAdapter(model);
  if (!Adapter) return payload;
  const body = record(payload);
  // Pi's additional_tools models can require a function outside body.tools.
  if (body.tool_choice != null && body.tool_choice !== 'auto') return payload;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const adapter = new Adapter();
  if (!adapter.shouldAddTool(body, tools)) return payload;
  return { ...body, tools: [{ type: adapter.toolType }, ...tools] };
}

export function createHostedSearchExtension(profiles: ReadonlyMap<string, Profile>) {
  return defineExtension({
    name: hostedSearchExtensionName,
    hooks: [hook(GenerationTask, {
      async beforeProviderRequest({ payload, model }, api, ctx) {
        // A recovered generation may still select an extension its profile has since lost.
        const chat = await api.snapshot(Chat, api.conversationId, ctx);
        if (chat && profiles.get(chat.profile)?.extensions.includes(hostedSearchExtensionName)) {
          return { payload: hostedSearchPayload(payload, model) };
        }
      }
    })]
  });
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
      const previous = search.metadata.searches;
      search.observe(event);
      if (search.metadata.searches !== previous) publish();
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
        if (event.type === 'start' && search.metadata.searches?.length) publish();
      }
    }
    output.end();
  }
  void forward();
  return output;
}
