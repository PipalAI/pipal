import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { calculateContextTokens, estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import type { Conversation, EntryRecord } from '@earendil-works/pi-durable';

export async function measureContext(conv: Conversation, entries: readonly EntryRecord[]) {
  // In ordinary chat the latest completed response already measures the entire prefix.
  // Only the user messages that follow it need estimating, even in a very long chat.
  let trailing = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.head !== undefined || entry.edits?.length || entry.model?.length !== 1) break;
    const message = entry.model[0];
    if (message.role === 'user') {
      trailing += estimateMessageTokens(message);
      continue;
    }
    if (message.role === 'assistant' && (message.stopReason === 'stop' || message.stopReason === 'length')
      && !message.content.some(block => block.type === 'toolCall') && calculateContextTokens(message.usage) > 0) {
      return {
        used: calculateContextTokens(message.usage) + trailing,
        reportedModel: i === entries.length - 1 ? `${message.provider}/${message.model}` : null
      };
    }
    break;
  }

  const tail = entries.at(-1);
  if (!tail) return { used: 0, reportedModel: null };
  const active = await conv.context(BACKGROUND_CONTEXT, { at: tail.id });
  // Follow Durable's compaction estimator: only a response recorded after the
  // active head can measure this prefix. Include edits and reordered tool results.
  const after = active.head?.id ?? 0;
  let start = 0;
  let used = 0;
  for (let i = active.entries.length - 1; i >= 0 && active.entries[i].id > after; i--) {
    const measured = active.contributions[i].findLast(m => m.role === 'assistant' && calculateContextTokens(m.usage) > 0);
    if (measured?.role !== 'assistant') continue;
    start = active.messages.lastIndexOf(measured) + 1;
    if (start > 0) { used = calculateContextTokens(measured.usage); break; }
  }
  for (let i = start; i < active.messages.length; i++) used += estimateMessageTokens(active.messages[i]);
  return { used, reportedModel: null };
}
