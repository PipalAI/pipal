import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { CompactionEntry, ResetEntry, UsageDoc, type Conversation, type Cursor, type EntryRecord, type UsageState } from '@earendil-works/pi-durable';
import { createCacheRebilledEstimate } from './cache-rebilled.ts';
import type { SessionInfo } from './contracts.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { readPages } from './view.ts';

function addDuration(sum: number | null, ms?: number) {
  return sum !== null && ms !== undefined && Number.isFinite(ms) && ms >= 0 ? sum + ms : null;
}

function countActivity(counts: SessionInfo['messages'], timing: SessionInfo['timing'], entry: EntryRecord) {
  if (CompactionEntry.is(entry) || ResetEntry.is(entry)) return;
  for (const message of entry.model ?? []) {
    counts.total++;
    if (message.role === 'assistant') {
      counts.assistant++;
      counts.toolCalls += readSearchMetadata(message).searches?.length ?? 0;
      timing.modelMs = addDuration(timing.modelMs, message.durationMs);
      for (const block of message.content) if (block.type === 'toolCall') counts.toolCalls++;
    } else if (message.role === 'toolResult') {
      counts.toolResults++;
      timing.toolMs = addDuration(timing.toolMs, message.durationMs);
    } else if (message.role === 'user') {
      counts.user++;
    }
  }
}

function usageTotals(usage: UsageState) {
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: 0 };
  for (const item of [...Object.values(usage.models), ...Object.values(usage.tools)]) {
    totals.input += item.input;
    totals.cacheRead += item.cacheRead;
    totals.cacheWrite += item.cacheWrite;
    totals.output += item.output;
    totals.total += item.totalTokens;
    totals.cost += item.cost.total;
  }
  return totals;
}

export async function readSessionInfo(
  conversation: Conversation, storage: string, cacheReadPrice: (provider: string, model: string) => number | undefined,
  signal?: AbortSignal
): Promise<SessionInfo> {
  // Capture usage and its ledger boundary together. Entries are immutable, so the
  // paged scan can release the commit line while a running conversation advances.
  const { maxEntryId, usage, models, specialists } = await conversation.commit(async tx => {
    const maxEntryId = await tx.latestEntryId(conversation.id);
    const ledger = await tx.doc(UsageDoc, conversation.id);
    const models = Object.entries(ledger.models).map(([model, item]) => ({
      model, input: item.input, cached: item.cacheRead, cacheWrite: item.cacheWrite, output: item.output, cost: item.cost.total
    }));
    const specialists = { count: 0, tokens: 0, cost: 0 };
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({ ownerConversationId: conversation.id }, 100, cursor);
      for (const child of page.items) {
        const usage = usageTotals(await tx.doc(UsageDoc, child.id));
        specialists.count++;
        specialists.tokens += usage.total;
        specialists.cost += usage.cost;
      }
      cursor = page.next;
    } while (cursor);
    return { maxEntryId, usage: usageTotals(ledger), models, specialists };
  }, context);
  const counts = { total: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0 };
  const timing: SessionInfo['timing'] = { modelMs: 0, toolMs: 0 };
  const estimate = createCacheRebilledEstimate(cacheReadPrice);
  if (maxEntryId !== undefined) {
    // Each row can include full-resolution model input for an attachment turn.
    const pages = readPages(cursor => conversation.entries({ order: 'ascending', maxEntryId }, 16, cursor, context), signal);
    for await (const entries of pages) {
      for (const entry of entries) {
        countActivity(counts, timing, entry);
        estimate.add(entry);
      }
    }
  }
  const uncached = usage.input + usage.cacheWrite;
  const tokens = {
    input: uncached + usage.cacheRead, cached: usage.cacheRead, uncached, output: usage.output, total: usage.total
  };
  return { id: String(conversation.id), storage, messages: counts, timing, tokens, cost: usage.cost, models,
    ...(specialists.count && { specialists }), cacheRebilled: estimate.totals };
}
