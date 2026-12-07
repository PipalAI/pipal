import type { ChatMessage, ConversationSnapshot } from '@pipal/core/contracts';
import { api } from './api';

type Page = Pick<ConversationSnapshot, 'messages' | 'before'>;
export type ToolCall = NonNullable<ChatMessage['calls']>[number];
type LiveTool = ConversationSnapshot['liveTools'][number];
type Row =
  | { kind: 'message'; key: string; message: ChatMessage }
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

  // Render a call and its result in the assistant's original order. A page can start
  // with an orphan result, and providers can reuse call IDs in a later round.
  #toolHistory = $derived.by(() => {
    const round = new Map<string, ToolCall>();
    const results = new Map<ToolCall, ChatMessage>();
    const rows: Row[] = [];
    for (const message of this.messages) {
      if (message.role !== 'tool') {
        round.clear();
        for (const call of message.calls ?? []) round.set(call.id, call);
      } else if (message.callId && !message.artifact) {
        const call = round.get(message.callId);
        if (call && call.name === message.name && !results.has(call)) {
          results.set(call, message);
          // The result updates its call, but a delegated task also has a transcript of its own.
          if (!message.delegation) continue;
        }
      }
      const calls = message.role === 'assistant' && !message.artifact ? message.calls : undefined;
      if (!calls?.length || message.text.trim() || message.searches?.length || message.sources?.length) {
        rows.push({ kind: 'message', key: message.id, message });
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
    const result = this.#toolHistory.results.get(call);
    if (result) return { status: result.failed ? 'failed' : 'completed', output: result.text };
    return this.snapshot?.liveTools.find(tool => this.liveCall(tool) === call);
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
    const changed = next.messages !== this.snapshot?.messages;
    const recent = this.#recent;
    let messages = next.messages;
    if (changed && recent.length) {
      if (recent.length === next.messages.length && recent.every((msg, i) => msg.id === next.messages[i].id)) {
        messages = recent;
      } else {
        const previous = new Map(recent.map(message => [message.id, message]));
        const overlap = next.messages.some(message => previous.has(message.id));
        if (!overlap) {
          // After a long disconnect the two windows may have a gap. Page from the new cursor.
          this.#history = undefined;
        } else {
          messages = next.messages.map(message => previous.get(message.id) ?? message);
          if ((this.#history || retainDisplaced) && this.snapshot && next.before !== this.snapshot.before) {
            const before = this.before;
            this.#history = { before, messages: outsideWindow(this.messages, messages) };
          }
        }
      }
    }
    if (changed) this.#recent = messages;
    this.snapshot = next;
  }

  fetchEarlier(id: string, before: number) {
    // Start retaining displaced messages before the page request goes in flight.
    this.#history ??= { messages: [], before };
    return api<Page>('conversations/' + id + '/history?before=' + before);
  }

  prepend(page: Page, requested: number) {
    if (!this.#history || this.before !== requested) return;
    const messages = [...outsideWindow(page.messages, this.messages), ...this.#history.messages];
    this.#history = { messages, before: page.before };
  }
}
