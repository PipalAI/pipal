import { afterEach, expect, it, vi } from 'vitest';
import type { RoutineNotification } from '@pipal/core';
import { telegramRoutineNotifier } from '../src/telegram.ts';

const run: RoutineNotification = {
  name: 'Morning report', status: 'completed', detail: 'Saved three stories.', timezone: 'Asia/Kolkata',
  scheduledAt: Date.parse('2027-01-01T01:30:00Z'), startedAt: Date.parse('2027-01-01T01:30:02Z'),
  finishedAt: Date.parse('2027-01-01T01:31:01Z')
};
const signal = new AbortController().signal;
function sender() {
  vi.stubEnv('PIPAL_TELEGRAM_BOT_TOKEN', '123:test_token');
  return telegramRoutineNotifier('-1001234567890')!;
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('requires an explicit routine channel and a server token', () => {
  vi.stubEnv('PIPAL_TELEGRAM_BOT_TOKEN', undefined);
  expect(telegramRoutineNotifier(undefined)).toBeUndefined();
  expect(() => telegramRoutineNotifier('@my_channel')).toThrow('PIPAL_TELEGRAM_BOT_TOKEN');
  sender();
  expect(telegramRoutineNotifier(undefined)).toBeUndefined();
});

it('posts the final text and local times in a single plain-text channel message', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(Response.json({ ok: true })));
  vi.stubGlobal('fetch', fetch);
  const notify = sender();
  await notify.send({ ...run, detail: run.detail + '\n' + '🌳'.repeat(3000) }, signal);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe('https://api.telegram.org/bot123:test_token/sendMessage');
  expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
  const body = JSON.parse(String(options!.body));
  expect(body.chat_id).toBe('-1001234567890');
  expect(body.parse_mode).toBeUndefined();
  expect(body.text).toContain('Morning report · completed');
  expect(body.text).toContain('07:00:00');
  expect(body.text).toContain('07:00:02');
  expect(body.text).toContain('07:01:01');
  expect(body.text).toContain('(Asia/Kolkata)\n\nSaved three stories.');
  expect(body.text.length).toBeLessThanOrEqual(4096);
  expect(body.text.isWellFormed() && body.text.endsWith('…')).toBe(true);
});

it('honors flood control and distinguishes known rejections from unconfirmed delivery', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ok: false, parameters: { retry_after: 41 } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }))
    .mockRejectedValueOnce(new TypeError('offline', { cause: { code: 'ECONNREFUSED' } }))
    .mockRejectedValueOnce(new TypeError('secret request detail', { cause: { code: 'ECONNRESET' } }))
    .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
    .mockResolvedValueOnce(Response.json({ ok: false, description: 'secret request detail' }, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const notify = sender();
  await expect(notify.send(run, signal)).resolves.toEqual({ retryAfterMs: 41000 });
  await expect(notify.send(run, signal)).resolves.toEqual({ retryAfterMs: 0 });
  await expect(notify.send(run, signal)).resolves.toEqual({ retryAfterMs: 0 });
  await expect(notify.send(run, signal)).rejects.toMatchObject({ code: 'telegram_unconfirmed', message: 'Telegram routine notification failed.' });
  await expect(notify.send(run, signal)).rejects.toMatchObject({ code: 'telegram_unconfirmed' });
  await expect(notify.send(run, signal)).rejects.toMatchObject({ code: 'telegram_403', message: 'Telegram routine notification failed.' });
});
