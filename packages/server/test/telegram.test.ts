import { afterEach, expect, it, vi } from 'vitest';
import type { RoutineNotification } from '@pipal/core';
import { telegramDirectMessages, telegramRoutineNotifier } from '../src/telegram.ts';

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
  expect(telegramDirectMessages(undefined)).toBeUndefined();
  expect(() => telegramRoutineNotifier('@my_channel')).toThrow('PIPAL_TELEGRAM_BOT_TOKEN');
  expect(() => telegramDirectMessages(321)).toThrow('PIPAL_TELEGRAM_BOT_TOKEN');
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
    .mockResolvedValueOnce(new Response('unreadable', { status: 429 }))
    .mockResolvedValueOnce(Response.json({ ok: false, description: 'secret request detail' }, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const notify = sender();
  await expect(notify.send(run, signal)).resolves.toEqual({ retryAfterMs: 41000 });
  await expect(notify.send(run, signal)).resolves.toEqual({ retryAfterMs: 0 });
  await expect(notify.send(run, signal)).resolves.toEqual({ retryAfterMs: 0 });
  await expect(notify.send(run, signal)).rejects.toMatchObject({ code: 'telegram_unconfirmed', message: 'Telegram message delivery failed.' });
  await expect(notify.send(run, signal)).rejects.toMatchObject({ code: 'telegram_unconfirmed' });
  await expect(notify.send(run, signal)).rejects.toMatchObject({ code: 'telegram_unconfirmed' });
  await expect(notify.send(run, signal)).rejects.toMatchObject({ code: 'telegram_403', message: 'Telegram message delivery failed.' });
});

it('retries only when every connection attempt failed before sending', async () => {
  const timeout = { code: 'ETIMEDOUT', syscall: 'connect' };
  const refused = { code: 'ECONNREFUSED' };
  const reset = { code: 'ECONNRESET' };
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const notify = sender();
  for (const cause of [timeout, { code: 'UND_ERR_CONNECT_TIMEOUT' }, new AggregateError([timeout, refused])]) {
    fetch.mockRejectedValueOnce(new TypeError('fetch failed', { cause }));
    await expect(notify.send(run, signal)).resolves.toEqual({ retryAfterMs: 0 });
  }
  for (const cause of [
    { code: 'ETIMEDOUT' }, { ...timeout, syscall: 'read' }, { code: 'UND_ERR_HEADERS_TIMEOUT' },
    { code: 'ENETUNREACH', syscall: 'read' }, new AggregateError([refused, { code: 'EHOSTUNREACH', syscall: 'write' }]),
    new AggregateError([]), Object.assign(new AggregateError([refused, reset]), refused)
  ]) {
    fetch.mockRejectedValueOnce(new TypeError('fetch failed', { cause }));
    await expect(notify.send(run, signal)).rejects.toMatchObject({ code: 'telegram_unconfirmed' });
  }
});

const owner = { message_id: 87, chat: { id: 321, type: 'private' }, from: { id: 321, is_bot: false }, text: 'What is due tomorrow?' };

it('polls only for messages and acknowledges an owner DM after it is saved', async () => {
  vi.stubEnv('PIPAL_TELEGRAM_BOT_TOKEN', '123:test_token');
  const controller = new AbortController();
  const updates = [
    { channel_post: owner }, { edited_message: owner }, { message: { ...owner, chat: { ...owner.chat, type: 'group' } } },
    { message: { ...owner, from: { id: 456, is_bot: false } } }, { message: { ...owner, chat: { ...owner.chat, id: 456 } } },
    { message: { ...owner, from: { ...owner.from, is_bot: true } } }, { message: { ...owner, business_connection_id: 'business' } },
    { message: { ...owner, text: undefined, caption: 'A photo' } }, { message: owner }
  ].map((value, index) => ({ update_id: index + 1, ...value }));
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, result: updates }))
    .mockImplementationOnce(async () => { controller.abort(); return Response.json({ ok: true, result: [] }); });
  vi.stubGlobal('fetch', fetch);
  const saved = Promise.withResolvers<void>();
  const receive = vi.fn(() => saved.promise);
  const polling = telegramDirectMessages(321)!.poll(receive, controller.signal);
  await vi.waitFor(() => expect(receive.mock.calls).toEqual([[87, owner.text]]));
  expect(fetch).toHaveBeenCalledTimes(1);
  saved.resolve();
  await polling;
  expect(fetch.mock.calls.map(([url, options]) => [url, JSON.parse(String(options!.body))])).toEqual([
    ['https://api.telegram.org/bot123:test_token/getUpdates', { timeout: 30, allowed_updates: ['message'] }],
    ['https://api.telegram.org/bot123:test_token/getUpdates', { timeout: 30, allowed_updates: ['message'], offset: updates.length + 1 }]
  ]);
});

it('retries the first unsaved update and leaves an existing webhook alone on conflict', async () => {
  vi.stubEnv('PIPAL_TELEGRAM_BOT_TOKEN', '123:test_token');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const batch = [{ update_id: 51, message: { ...owner, message_id: 10 } }, { update_id: 52, message: { ...owner, message_id: 11 } }];
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, result: batch }))
    .mockResolvedValueOnce(Response.json({ ok: true, result: batch.slice(1) }))
    .mockResolvedValueOnce(Response.json({ ok: false, description: 'fixture detail' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  const receive = vi.fn<(_id: number, _text: string) => Promise<void>>()
    .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('temporary write failure')).mockResolvedValueOnce(undefined);
  try {
    await telegramDirectMessages(321)!.poll(receive, signal);
    expect(receive.mock.calls.map(([id]) => id)).toEqual([10, 11, 11]);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).offset)).toEqual([undefined, 52, 53]);
    expect(fetch.mock.calls.every(([url]) => String(url).endsWith('/getUpdates'))).toBe(true);
    expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{ event: 'telegram_dm_poll_retry' }, { event: 'telegram_dm_poll_stopped', status: 409 }]);
  } finally { warn.mockRestore(); }
});

it('replies privately to the original message and keeps long replies within Telegram’s limit', async () => {
  vi.stubEnv('PIPAL_TELEGRAM_BOT_TOKEN', '123:test_token');
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetch);
  const { sender } = telegramDirectMessages(321)!;
  expect(sender.destination).toBe('telegram:dm:123:321');
  await sender.send({ messageId: 87, text: 'Friday at 10.' }, signal);
  await sender.send({ messageId: 88, text: '🌳'.repeat(3000) }, signal);
  const [reply, longer] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init!.body)));
  expect(reply).toEqual({
    chat_id: 321, text: 'Friday at 10.', reply_parameters: { message_id: 87, allow_sending_without_reply: true },
    link_preview_options: { is_disabled: true }
  });
  expect(longer.text.length).toBeLessThanOrEqual(4096);
  expect(longer.text.isWellFormed() && longer.text.endsWith('Full reply in Pipal.')).toBe(true);
});
