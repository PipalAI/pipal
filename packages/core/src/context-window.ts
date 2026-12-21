import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { calculateContextTokens, estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import type { Conversation, EntryId, EntryRecord } from '@earendil-works/pi-durable';

// Pi Durable inserts this text for each unanswered call. The test compares
// partial rounds with Pi's derived context so an upstream change is visible.
const missingResultTokens = estimateTextTokens('Tool result unavailable: history ends before this call completed.');

function measureResponse(message: AssistantMessage, trailing: number, isTail: boolean, results?: Set<string>) {
  if (message.stopReason !== 'stop' && message.stopReason !== 'length' && message.stopReason !== 'toolUse') return;
  const measured = calculateContextTokens(message.usage);
  if (!(measured > 0)) return;
  let calls: Set<string> | undefined;
  for (const block of message.content) {
    if (block.type !== 'toolCall') continue;
    calls ??= new Set();
    if (typeof block.id !== 'string' || !block.id || calls.has(block.id)) return;
    calls.add(block.id);
  }
  if (results) {
    for (const id of results) if (!calls?.delete(id)) return;
  }
  const missing = calls?.size ?? 0;
  if (missing && message.stopReason === 'stop') return;
  return {
    used: measured + missing * missingResultTokens + trailing,
    reportedModel: isTail && message.stopReason !== 'toolUse' && !missing ? `${message.provider}/${message.model}` : null
  };
}

export async function measureContext(conv: Conversation, entries: readonly EntryRecord[], at: EntryId) {
  // The latest completed response measures the prefix. Estimate just its
  // tool results and any subsequent user messages, even in a very long chat.
  let trailing = 0;
  let results: Set<string> | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.head !== undefined || entry.edits?.length) break;
    if (!entry.model?.length) continue;
    if (entry.model.length !== 1) break;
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
    if (message.role === 'assistant') {
      // Durable removes these attempts before pairing calls with later results.
      if (message.stopReason === 'aborted' || message.stopReason === 'error') continue;
      const measured = measureResponse(message, trailing, i === entries.length - 1, results);
      if (measured) return measured;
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
