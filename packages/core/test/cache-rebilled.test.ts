import type { AssistantMessage } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
import { createCacheRebilledEstimate } from '../src/cache-rebilled.ts';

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
  const catalog = vi.fn(() => 0.5);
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

it.each(['pi.compaction', 'pi.reset'])('clears the previous request and cache activity on %s', kind => {
  const tracker = createCacheRebilledEstimate(() => 0);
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
