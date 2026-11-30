import type { ChatMessage, ConversationSnapshot } from '@pipal/core/contracts';
import { api } from './api';

type Page = Pick<ConversationSnapshot, 'messages' | 'before'>;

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
