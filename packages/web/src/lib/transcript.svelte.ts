import type { ChatMessage, ConversationSnapshot } from '@pipal/core/contracts';
import { request } from './api';

type Page = Pick<ConversationSnapshot, 'messages' | 'before'>;
export type ToolCall = NonNullable<ChatMessage['calls']>[number];
type LiveTool = ConversationSnapshot['liveTools'][number];
type Row =
  | { kind: 'message'; key: string | symbol; message: ChatMessage }
  | { kind: 'tools'; key: string; calls: ToolCall[] }
  | { kind: 'gap'; key: 'gap' };

function outsideWindow(messages: ChatMessage[], window: ChatMessage[]) {
  // Both ranges are ordered and pages never split an entry. Only the suffix can overlap.
  if (!messages.length || !window.length) return messages;
  const first = parseInt(window[0].id, 10);
  let end = messages.length;
  while (end && parseInt(messages[end - 1].id, 10) >= first) end--;
  return end === messages.length ? messages : messages.slice(0, end);
}

// An absent cursor means the beginning of the chat.
function earliest(a?: number, b?: number) {
  return (a ?? 0) < (b ?? 0) ? a : b;
}

function hasContent(message: ChatMessage) {
  return message.outputLimited || !message.calls?.length || message.text.trim() || message.searches?.length || message.sources?.length;
}

export class Transcript {
  snapshot = $state.raw<ConversationSnapshot>();
  #recent = $state.raw<ChatMessage[]>([]);
  #history = $state.raw<Page & { temporary?: boolean }>();
  // A distant message link can open a second range before the continuous live window.
  #excerpt = $state.raw<Page & { next: number }>();
  get #edge() { return (this.#history ?? this.snapshot)?.before; }
  get before() { return this.#excerpt ? this.#excerpt.before : this.#edge; }
  #tail = $derived(this.#history?.messages.length ? [...this.#history.messages, ...this.#recent] : this.#recent);

  partialKey = $state.raw<symbol>();

  // Stable row objects keep Svelte from updating every earlier entry on each append.
  #messageRows = new WeakMap<ChatMessage, Row>();

  // Render a call and its result in the assistant's original order. A page can start
  // with an orphan result, and providers can reuse call IDs in a later round.
  #toolHistory = $derived.by(() => {
    const round = new Map<string, ToolCall>();
    const results = new Map<ToolCall, Pick<LiveTool, 'status' | 'output'>>();
    const rows: Row[] = [];
    const messages = this.#excerpt ? [...this.#excerpt.messages, null, ...this.#tail] : this.#tail;
    for (const message of messages) {
      if (!message) {
        round.clear(); // Never associate calls and results across a gap.
        rows.push({ kind: 'gap', key: 'gap' });
        continue;
      }
      if (message.role !== 'tool') {
        round.clear();
        for (const call of message.calls ?? []) {
          if (message.outputLimited) results.set(call, { status: 'not run', output: '' });
          else round.set(call.id, call);
        }
      } else if (message.callId && !message.artifact) {
        const call = round.get(message.callId);
        if (call && call.name === message.name && !results.has(call)) {
          results.set(call, { status: message.failed ? 'failed' : 'completed', output: message.text });
          // The result updates its call, but a delegated task also has a transcript of its own.
          if (!message.delegation) continue;
        }
      }
      const calls = message.role === 'assistant' && !message.artifact ? message.calls : undefined;
      if (!calls || hasContent(message)) {
        let row = this.#messageRows.get(message);
        if (!row) {
          row = { kind: 'message', key: message.id, message };
          this.#messageRows.set(message, row);
        }
        rows.push(row);
      }
      if (calls?.length) {
        const previous = rows.at(-1);
        if (previous?.kind === 'tools') previous.calls.push(...calls);
        else rows.push({ kind: 'tools', key: 'tools:' + message.id, calls: [...calls] });
      }
    }
    return { rows, results, round };
  });
  get rows() { return this.#toolHistory.rows; }

  liveCall(tool: LiveTool) {
    if (!tool.callId) return;
    const call = this.#toolHistory.round.get(tool.callId);
    return call?.name === tool.name ? call : undefined;
  }

  activity(call: ToolCall) {
    return this.#toolHistory.results.get(call) ?? this.snapshot?.liveTools.find(tool => this.liveCall(tool) === call);
  }

  liveToolKey(index: number) {
    const snapshot = this.snapshot!;
    // runId names the generation, which owns one ordered tool round.
    if (snapshot.runId !== undefined) return `${snapshot.id}:run:${snapshot.runId}:${index}`;

    const tool = snapshot.liveTools[index];
    if (tool.approval) return `${snapshot.id}:approval:${tool.approval.taskId}`;
    return tool;
  }

  apply(next: ConversationSnapshot, retainDisplaced = false) {
    // Persisted messages are immutable. Stream updates usually change only live output.
    const previous = this.snapshot;
    if (next.messages !== previous?.messages || next.before !== previous?.before) this.#recent = this.#mergeWindow(next, retainDisplaced);
    const tail = next.messages.at(-1);
    const lastId = previous?.messages.at(-1)?.id;
    if (next.partial) {
      if (!this.partialKey || lastId !== tail?.id || previous?.runId !== next.runId) this.partialKey = Symbol();
    } else if (this.partialKey) {
      // Only the immediate successor can inherit the partial. Moving a live
      // delegation or search across it would lose focus inside that activity.
      if (previous && tail?.role === 'assistant' && tail.text.startsWith(previous.partial)
        && next.messages.at(-2)?.id === lastId && (next.runId === undefined || next.runId === previous.runId)
        && !next.delegations?.length && !next.liveSearches?.length) {
        this.#messageRows.set(tail, { kind: 'message', key: this.partialKey, message: tail });
      }
      this.partialKey = undefined;
    }
    this.snapshot = next;
  }

  #mergeWindow(next: ConversationSnapshot, retainDisplaced: boolean) {
    const recent = this.#recent;
    const incoming = next.messages;
    if (!this.snapshot) return incoming;
    if (next.before === this.snapshot.before && recent.length === incoming.length &&
      recent.every((msg, i) => msg.id === incoming[i].id)) return recent;
    const previous = new Map(recent.map(message => [message.id, message]));
    if (!incoming.some(message => previous.has(message.id))) {
      // After a long disconnect the two windows may have a gap. Page from the new cursor.
      this.#excerpt = this.#history = undefined;
      return incoming;
    }
    // An interrupted jump or a pause while reading must not retain every future turn.
    if (!retainDisplaced && this.#history?.temporary && !this.#excerpt) this.#history = undefined;
    if ((this.#history || retainDisplaced) && next.before !== this.snapshot.before) {
      // A wider reconnect can cover the missing range, or part of either loaded page.
      const joined = this.#excerpt && (next.before ?? 0) < this.#excerpt.next ? this.#excerpt : undefined;
      const retained = joined ? [...joined.messages, ...this.#tail] : this.#tail;
      const edge = joined ? this.before : this.#edge;
      if (joined) this.#excerpt = undefined;
      this.#history = { before: earliest(next.before, edge), messages: outsideWindow(retained, incoming),
        temporary: !this.#history || this.#history.temporary };
    }
    return incoming.map(message => previous.get(message.id) ?? message);
  }

  fetchEarlier(id: string, before: number, signal?: AbortSignal) {
    // Keep the range even if the reader resumes following while the request is in flight.
    this.#history ??= { messages: [], before };
    this.#history.temporary = false;
    return request<Page>('conversations/' + id + '/history?before=' + before, { signal });
  }

  prepend(page: Page, requested: number) {
    const current = this.before;
    if (!this.#history || !current || current > requested || current <= (page.before ?? 0)) return;
    if (this.#excerpt) {
      this.#excerpt = { messages: [...page.messages, ...this.#excerpt.messages], before: page.before, next: this.#excerpt.next };
    } else {
      const messages = [...outsideWindow(page.messages, this.#tail), ...this.#history.messages];
      this.#history = { messages, before: page.before };
    }
  }

  async readExcerpt(id: string, signal: AbortSignal, target?: string) {
    const excerpt = this.#excerpt;
    const extend = target ? undefined : excerpt;
    const entry = extend?.next ?? Number(target?.split('.')[0]);
    // Stop at the first loaded entry when following a link above the excerpt.
    const above = !extend && entry <= (this.before ?? 0);
    const boundary = () => above ? this.before : this.#edge;
    const edge = boundary();
    if (!edge || !Number.isSafeInteger(entry) || entry > edge) return;
    const range = (extend ? 'from=' : 'around=') + entry;
    const page = await request<Page & { next: number | null }>(
      'conversations/' + id + '/history?before=' + edge + '&' + range, { signal });
    // A wider live window can fill some or all of this request while it is in flight.
    const current = boundary();
    if (signal.aborted || !current || current > edge || entry > current || (!above && excerpt !== this.#excerpt)) return;
    if (page.next === undefined) throw new Error('The server did not return the requested range. Reload Pipal.');
    if (target && !page.messages.some(m => m.id === target && m.role !== 'tool' && !m.artifact && hasContent(m))) return;

    this.#history ??= { messages: [], before: current };
    const next = page.next && page.next <= current ? page.next : undefined;
    if (above && !next) return this.prepend(page, current);
    if (extend) {
      page.messages = [...extend.messages, ...page.messages];
      page.before = extend.before;
    } else if (!above && excerpt && (page.before ?? 0) < excerpt.next) {
      // An adjacent newer link can overlap the context we already loaded.
      page.messages = [...outsideWindow(excerpt.messages, page.messages), ...page.messages];
      page.before = earliest(excerpt.before, page.before);
    }
    this.#excerpt = next ? { ...page, next } : undefined;
    if (!next) this.prepend(page, current);
  }
}
