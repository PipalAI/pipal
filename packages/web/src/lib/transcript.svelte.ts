import type { ChatMessage, ConversationSnapshot } from '@pipal/core/contracts';
import { request } from './api';

type Page = Pick<ConversationSnapshot, 'messages' | 'before'>;
export type ToolCall = NonNullable<ChatMessage['calls']>[number];
type LiveTool = ConversationSnapshot['liveTools'][number];
type Row =
  | { kind: 'message'; key: string | symbol; message: ChatMessage }
  | { kind: 'tools'; key: string; calls: ToolCall[] };

function outsideWindow(messages: ChatMessage[], window: ChatMessage[]) {
  const ids = new Set(window.map(message => message.id));
  return messages.filter(message => !ids.has(message.id));
}

export class Transcript {
  snapshot = $state.raw<ConversationSnapshot>();
  #recent = $state.raw<ChatMessage[]>([]);
  #history = $state.raw<Page>();
  before = $derived(this.#history ? this.#history.before : this.snapshot?.before);
  messages = $derived(this.#history?.messages.length ? [...this.#history.messages, ...this.#recent] : this.#recent);

  partialKey = $state.raw<symbol>();

  // Stable row objects keep Svelte from updating every earlier entry on each append.
  #messageRows = new WeakMap<ChatMessage, Row>();

  // Render a call and its result in the assistant's original order. A page can start
  // with an orphan result, and providers can reuse call IDs in a later round.
  #toolHistory = $derived.by(() => {
    const round = new Map<string, ToolCall>();
    const results = new Map<ToolCall, Pick<LiveTool, 'status' | 'output'>>();
    const rows: Row[] = [];
    for (const message of this.messages) {
      if (message.role !== 'tool') {
        round.clear();
        for (const call of message.calls ?? []) round.set(call.id, call);
      } else if (message.callId && !message.artifact) {
        const call = round.get(message.callId);
        if (call && call.name === message.name && !results.has(call)) {
          results.set(call, { status: message.failed ? 'failed' : 'completed', output: message.text });
          // The result updates its call, but a delegated task also has a transcript of its own.
          if (!message.delegation) continue;
        }
      }
      const calls = message.role === 'assistant' && !message.artifact ? message.calls : undefined;
      if (!calls?.length || message.text.trim() || message.searches?.length || message.sources?.length) {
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
    if (tool.delegation) return `${snapshot.id}:delegate:${tool.delegation.conversationId}`;
    return tool;
  }

  apply(next: ConversationSnapshot, retainDisplaced = false) {
    // Persisted messages are immutable. Stream updates usually change only live output.
    const previous = this.snapshot;
    if (next.messages !== previous?.messages) this.#recent = this.#mergeWindow(next, retainDisplaced);
    const tail = next.messages.at(-1);
    const lastId = previous?.messages.at(-1)?.id;
    if (next.partial) {
      if (!this.partialKey || lastId !== tail?.id || previous?.runId !== next.runId) this.partialKey = Symbol();
    } else if (this.partialKey) {
      // Only the immediate successor can inherit the partial. Moving a live
      // delegation or search across it would lose focus inside that activity.
      if (previous && tail?.role === 'assistant' && tail.text === previous.partial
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
    if (!recent.length) return incoming;
    if (recent.length === incoming.length && recent.every((msg, i) => msg.id === incoming[i].id)) return recent;
    const previous = new Map(recent.map(message => [message.id, message]));
    if (!incoming.some(message => previous.has(message.id))) {
      // After a long disconnect the two windows may have a gap. Page from the new cursor.
      this.#history = undefined;
      return incoming;
    }
    if ((this.#history || retainDisplaced) && next.before !== this.snapshot?.before) {
      this.#history = { before: this.before, messages: outsideWindow(this.messages, incoming) };
    }
    return incoming.map(message => previous.get(message.id) ?? message);
  }

  fetchEarlier(id: string, before: number, signal?: AbortSignal) {
    // Start retaining displaced messages before the page request goes in flight.
    this.#history ??= { messages: [], before };
    return request<Page>('conversations/' + id + '/history?before=' + before, { signal });
  }

  prepend(page: Page, requested: number) {
    if (!this.#history || this.before !== requested) return;
    const messages = [...outsideWindow(page.messages, this.messages), ...this.#history.messages];
    this.#history = { messages, before: page.before };
  }
}
