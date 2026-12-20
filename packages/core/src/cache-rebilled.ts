import { CompactionEntry, ResetEntry, type EntryRecord } from '@earendil-works/pi-durable';

// Pi coding-agent 1.6's cache-stats.ts treats up to 1,024 tokens as cache breakpoint noise.
const noiseFloor = 1024;

export function createCacheRebilledEstimate(
  cacheReadPrice: (provider: string, model: string) => number | undefined,
  previousPrompt = 0, reportedCache = false,
  totals: { tokens: number; misses: number; cost: number | null } = { tokens: 0, misses: 0, cost: 0 }
) {
  function add(entry: Pick<EntryRecord, 'kind' | 'model'>) {
    if (entry.kind === CompactionEntry.kind || entry.kind === ResetEntry.kind) {
      previousPrompt = 0;
      reportedCache = false;
      return;
    }
    for (const message of entry.model ?? []) {
      if (message.role !== 'assistant') continue;
      const { input, cacheRead, cacheWrite, cost } = message.usage;
      const paid = input + cacheWrite;
      const prompt = paid + cacheRead;
      if (prompt === 0) continue;

      const missed = Math.min(prompt, previousPrompt) - cacheRead;
      previousPrompt = prompt;
      reportedCache ||= cacheRead + cacheWrite > 0;
      if (!reportedCache || missed <= noiseFloor) continue;

      totals.tokens += missed;
      totals.misses++;
      if (totals.cost === null) continue;
      const paidRate = (cost.input + cost.cacheWrite) / paid;
      let readRate: number;
      if (cacheRead > 0) {
        readRate = cost.cacheRead / cacheRead;
      } else {
        // A full miss has no observed read rate. The catalog price is in USD per million tokens.
        const price = cacheReadPrice(message.provider, message.model);
        if (price === undefined) {
          totals.cost = null;
          continue;
        }
        readRate = price / 1_000_000;
      }
      totals.cost += missed * Math.max(0, paidRate - readRate);
    }
  }
  function copy() {
    return createCacheRebilledEstimate(cacheReadPrice, previousPrompt, reportedCache, { ...totals });
  }
  return { add, totals, copy };
}
