import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { calculateContextTokens, estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import type { Conversation, EntryId, EntryRecord } from '@earendil-works/pi-durable';

// Pi can insert missing tool results and drop unmatched ones. Reordering alone
// leaves the token sum unchanged when each call has exactly one result.
function completeResponse(message: AssistantMessage, results?: Set<string>) {
  if (message.stopReason !== 'stop' && message.stopReason !== 'length'
      && !(message.stopReason === 'toolUse' && results)) return false;
  for (const block of message.content) {
    if (block.type === 'toolCall' && !results?.delete(block.id)) return false;
  }
  return !results?.size;
}

export async function measureContext(conv: Conversation, entries: readonly EntryRecord[], at: EntryId) {
  // The latest completed response measures the prefix. Estimate just its
  // tool results and any subsequent user messages, even in a very long chat.
  let trailing = 0;
  let results: Set<string> | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.head !== undefined || entry.edits?.length || entry.model?.length !== 1) break;
    const message = entry.model[0];
    if (message.role === 'toolResult') {
      results ??= new Set();
      if (results.has(message.toolCallId)) break;
      results.add(message.toolCallId);
    }
    if (message.role === 'user' || message.role === 'toolResult') {
      trailing += estimateMessageTokens(message);
      continue;
    }
    if (message.role === 'assistant' && completeResponse(message, results)) {
      const measured = calculateContextTokens(message.usage);
      if (measured > 0) return {
        used: measured + trailing,
        reportedModel: i === entries.length - 1 ? `${message.provider}/${message.model}` : null
      };
    }
    break;
  }

  const active = await conv.context(BACKGROUND_CONTEXT, { at });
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
