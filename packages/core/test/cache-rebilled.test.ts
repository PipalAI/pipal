import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, MemoryStorage, UsageDoc } from '@earendil-works/pi-durable';
import { createSessionInfoReader } from '../src/session-info.ts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
import { createCacheRebilledEstimate } from '../src/cache-rebilled.ts';

const model = { ...fauxProvider().provider.getModels()[0], cost: { input: 2, output: 0, cacheRead: 0.5, cacheWrite: 4 } };

function response(input: number, cacheRead = 0, cacheWrite = 0, model = 'first') {
  const message: AssistantMessage = {
    role: 'assistant', api: 'openai-responses', model, provider: 'openai', timestamp: 0, content: [], stopReason: 'stop',
    usage: {
      input, cacheRead, cacheWrite, output: 0, totalTokens: input + cacheRead + cacheWrite,
      cost: { input: input * 2e-6, cacheRead: cacheRead * 1e-6, cacheWrite: cacheWrite * 4e-6, output: 0,
        total: input * 2e-6 + cacheRead * 1e-6 + cacheWrite * 4e-6 }
    }
  };
  return { kind: 'pi.assistant', model: [message] };
}

it('estimates the extra cost of repeated prompt tokens at the recorded input, write and read rates', () => {
  const catalog = vi.fn(() => model);
  const tracker = createCacheRebilledEstimate(catalog);
  tracker.add(response(6000));
  tracker.add(response(1000, 2000, 1000));
  expect(tracker.totals).toMatchObject({ misses: 1, tokens: 2000 });
  expect(tracker.totals.cost).toBeCloseTo(0.004, 9);
  expect(catalog).not.toHaveBeenCalled();

  // An empty failed response preserves the last usable baseline. A model switch counts as a miss.
  tracker.add(response(0));
  tracker.add(response(5000, 0, 0, 'switched'));
  expect(catalog).toHaveBeenCalledWith('openai', 'switched');
  expect(tracker.totals).toMatchObject({ misses: 2, tokens: 6000 });
  expect(tracker.totals.cost).toBeCloseTo(0.01, 9);
});

it('prices full misses by the current prompt size without changing stored costs', () => {
  const tier = { ...model.cost, inputTokensAbove: 4000, cacheRead: 1 };
  const tracker = createCacheRebilledEstimate(() => ({ ...model, cost: { ...model.cost, tiers: [tier] } }));
  tracker.add(response(0, 3000));
  tracker.add(response(4000)); // 3000 repeated at the base read rate
  const long = response(3001, 0, 1000); // a write takes the request above the threshold
  const before = structuredClone(long);
  tracker.add(long);
  expect(long).toEqual(before);
  expect(tracker.totals.cost).toBeCloseTo(3000 * 1.5e-6 + 4000 * (long.model[0].usage.cost.total / 4001 - 1e-6), 9);
});

it.each([0.5, 2.5])('uses the observed OpenAI service multiplier %s for full misses', multiplier => {
  const tracker = createCacheRebilledEstimate(() => model);
  tracker.add(response(0, 6000));
  const miss = response(4000, 0, 2000);
  const { cost } = miss.model[0].usage;
  cost.input *= multiplier;
  cost.cacheWrite *= multiplier;
  cost.total = cost.input + cost.cacheWrite;
  tracker.add(miss);
  expect(tracker.totals.cost).toBeCloseTo(cost.total - 6000 * 0.5e-6 * multiplier, 9);
});

it.each(['pi.compaction', 'pi.reset'])('clears the previous request and cache activity on %s', kind => {
  const tracker = createCacheRebilledEstimate(() => model);
  tracker.add(response(0, 4096));
  tracker.add(response(1024, 3072));
  tracker.add({ kind });
  tracker.add(response(4096));
  tracker.add(response(4096));
  expect(tracker.totals).toEqual({ misses: 0, tokens: 0, cost: 0 });
});

it('preserves counts when the model for a full miss has no catalog price', () => {
  const tracker = createCacheRebilledEstimate(() => undefined);
  tracker.add(response(0, 3000));
  tracker.add(response(3000));
  tracker.add(response(2000, 1000));
  expect(tracker.totals).toEqual({ misses: 2, tokens: 5000, cost: null });
});

it('refreshes spend independently and resumes the cache estimate at the next entry', async () => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  try {
    const conv = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    const read = createSessionInfoReader('', () => model);
    const scan = vi.spyOn(conv, 'entries');
    const first = await conv.commit(tx => tx.appendEntry(conv.id, response(0, 4096)), context);
    expect((await read(conv)).messages.total).toBe(1);
    scan.mockClear();
    // A summary attempt can change the ledger without producing a transcript entry.
    await conv.commit(async tx => {
      (await tx.doc(UsageDoc, conv.id)).models['openai/first'] = response(3000).model[0].usage;
    }, context);
    expect((await read(conv)).tokens.total).toBe(3000);
    expect(scan).not.toHaveBeenCalled();
    await conv.commit(tx => tx.appendEntry(conv.id, response(5000)), context);
    expect(await read(conv)).toMatchObject({ messages: { total: 2 }, cacheRebilled: { misses: 1, tokens: 4096 } });
    expect(scan.mock.calls[0][0].minEntryId).toBe(first.id + 1);
  } finally { await harness.close(context); }
});

it('keeps the newest chat warm when an earlier scan finishes last', async () => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  try {
    const create = () => harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    const a = await create(), b = await create();
    await a.commit(tx => tx.appendEntry(a.id, response(4000)), context);
    await b.commit(tx => tx.appendEntry(b.id, response(8000)), context);
    const read = createSessionInfoReader('', () => model);
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const entries = a.entries.bind(a);
    vi.spyOn(a, 'entries').mockImplementationOnce(async (...args) => {
      started.resolve();
      await resume.promise;
      return entries(...args);
    });
    const slow = read(a);
    await started.promise;
    const current = await read(b);
    resume.resolve();
    expect((await slow).id).toBe(String(a.id));
    const scan = vi.spyOn(b, 'entries');
    expect(await read(b)).toEqual(current);
    expect(scan).not.toHaveBeenCalled();
  } finally { await harness.close(context); }
});
