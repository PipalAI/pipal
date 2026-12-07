import type { UserMessage } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { withRequestTimes, withoutRequestTime } from '../src/request-time.ts';

it('preserves attachments when adding and removing request-time context', () => {
  const image = { type: 'image' as const, data: 'encoded', mimeType: 'image/png' };
  const message: UserMessage = { role: 'user', content: [image, { type: 'text', text: 'Explain this.' }], timestamp: Date.parse('2026-12-08T07:00:00Z') };
  const original = structuredClone(message);
  const annotated = withRequestTimes([message])[0] as UserMessage;
  expect(annotated.content).toEqual([expect.objectContaining({ type: 'text' }), ...message.content]);
  expect(withoutRequestTime(annotated)).toEqual(message.content);
  expect(message).toEqual(original);
});

it.each([undefined, null, 0, -1, NaN, Infinity, 1.5, 8_640_000_000_000_001])('ignores invalid or legacy request timestamps: %s', timestamp => {
  const message = { role: 'user', content: 'Original input.', timestamp } as UserMessage;
  expect(withRequestTimes([message])[0]).toBe(message);
});
