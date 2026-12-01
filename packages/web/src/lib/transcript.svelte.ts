import type { ChatMessage, ConversationSnapshot } from '@pipal/core/contracts';
import { api } from './api';

type Page = Pick<ConversationSnapshot, 'messages' | 'before'>;
type ToolCall = NonNullable<ChatMessage['calls']>[number];
type LiveTool = ConversationSnapshot['liveTools'][number];

function outsideWindow(messages: ChatMessage[], window: ChatMessage[]) {
  const ids = new Set(window.map(message => message.id));
  return messages.filter(message => !ids.has(message.id));
}

export class Transcript {
  snapshot = $state.raw<ConversationSnapshot>();
  #recent = $derived(this.snapshot?.messages ?? []);
  #history = $state.raw<Page>();
  before = $derived(this.#history ? this.#history.before : this.snapshot?.before);
  messages = $derived(this.#history?.messages.length ? [...this.#history.messages, ...this.#recent] : this.#recent);

  // Render a call and its result in the assistant's original order. A page can start
  // with an orphan result, and providers can reuse call IDs in a later round.
  #toolHistory = $derived.by(() => {
    const round = new Map<string, ToolCall>();
    const results = new Map<ToolCall, ChatMessage>();
    const entries = this.messages.filter(message => {
      if (message.role !== 'tool') {
        round.clear();
        for (const call of message.calls ?? []) round.set(call.id, call);
      } else if (message.callId && !message.delegation) {
        const call = round.get(message.callId);
        if (call && call.name === message.name && !results.has(call)) {
          results.set(call, message);
          return false;
        }
      }
      return true;
    });
    return { entries, results, round };
  });
  get entries() { return this.#toolHistory.entries; }

  liveCall(tool: LiveTool) {
    if (!tool.callId || tool.approval || tool.delegation) return;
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
    const recent = this.#recent;
    if (next.messages !== recent && recent.length) {
      if (recent.length === next.messages.length && recent.every((msg, i) => msg.id === next.messages[i].id)) {
        next = { ...next, messages: recent };
      } else {
        const previous = new Map(recent.map(message => [message.id, message]));
        const overlap = next.messages.some(message => previous.has(message.id));
        if (!overlap) {
          // After a long disconnect the two windows may have a gap. Page from the new cursor.
          this.#history = undefined;
        } else {
          next = { ...next, messages: next.messages.map(message => previous.get(message.id) ?? message) };
          if ((this.#history || retainDisplaced) && this.snapshot && next.before !== this.snapshot.before) {
            const before = this.before;
            this.#history = { before, messages: outsideWindow(this.messages, next.messages) };
          }
        }
      }
    }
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
