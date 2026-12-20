import type { Api, Model } from '@earendil-works/pi-ai';
import { calculateCost } from '@earendil-works/pi-ai/models';
import { CompactionEntry, ResetEntry, type EntryRecord } from '@earendil-works/pi-durable';

// Pi coding-agent 1.6's cache-stats.ts treats up to 1,024 tokens as cache breakpoint noise.
const noiseFloor = 1024;

export type RecordedModel = (provider: string, model: string) => Model<Api> | undefined;

export function createCacheRebilledEstimate(
  recordedModel: RecordedModel,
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
        const model = recordedModel(message.provider, message.model);
        if (!model) {
          totals.cost = null;
          continue;
        }
        // Price a fully cached prompt at this request's context tier. Pi writes into usage.cost.
        const cached = { ...message.usage, input: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: prompt, cost: { ...cost } };
        readRate = calculateCost(model, cached).cacheRead / prompt;
        // Pi scales all OpenAI prices together after calculateCost. Infer that scale
        // from the recorded charge, assuming the catalog has not changed since then.
        if (message.provider === 'openai') {
          const list = calculateCost(model, { ...message.usage, cost: cached.cost });
          const listPaid = list.input + list.cacheWrite;
          if (listPaid > 0) readRate *= (cost.input + cost.cacheWrite) / listPaid;
        }
      }
      totals.cost += missed * Math.max(0, paidRate - readRate);
    }
  }
  function copy() {
    return createCacheRebilledEstimate(recordedModel, previousPrompt, reportedCache, { ...totals });
  }
  return { add, totals, copy };
}
