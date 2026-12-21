import { setTimeout as delay } from 'node:timers/promises';
import type { DirectMessenger, RoutineNotification, RoutineNotifier } from '@pipal/core';

const textLimit = 4096;

function notificationText(run: RoutineNotification) {
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: run.timezone, day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'shortOffset'
  });
  const lines = [run.name + ' · ' + run.status, 'Scheduled ' + clock.format(run.scheduledAt)];
  if (run.startedAt !== undefined) lines.push('Started ' + clock.format(run.startedAt));
  lines.push('Finished ' + clock.format(run.finishedAt) + ' (' + run.timezone + ')');
  if (run.detail) lines.push('', run.detail.slice(0, textLimit));
  return lines.join('\n');
}

const connectionFailures = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function failedBeforeSend(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  // Node copies the first connection error's code onto the aggregate.
  if ('errors' in cause) return Array.isArray(cause.errors) && cause.errors.length > 0 && cause.errors.every(failedBeforeSend);
  const { code, syscall } = cause as NodeJS.ErrnoException;
  if (syscall && syscall !== 'connect' && syscall !== 'getaddrinfo') return false;
  return code === 'ETIMEDOUT' ? syscall === 'connect' : !!code && connectionFailures.has(code);
}

function deliveryError(code: string) {
  // Fetch errors and Telegram error descriptions can contain request details, including a bot token.
  return Object.assign(new Error('Telegram message delivery failed.'), { code });
}

function botApi() {
  const token = process.env.PIPAL_TELEGRAM_BOT_TOKEN?.trim();
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error('Set PIPAL_TELEGRAM_BOT_TOKEN to the BotFather token for the configured Telegram bot.');
  }
  function post(method: string, body: object, signal: AbortSignal, timeout: number) {
    return fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
  }
  async function send(chatId: string | number, value: string, signal: AbortSignal, replyTo?: number) {
    const suffix = replyTo ? '…\n\nFull reply in Pipal.' : '…';
    let text = value.slice(0, textLimit).toWellFormed();
    if (value.length > textLimit) text = text.slice(0, textLimit - suffix.length).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + suffix;
    let response: Response;
    try {
      response = await post('sendMessage', {
        chat_id: chatId, text, link_preview_options: { is_disabled: true },
        ...(replyTo && { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } })
      }, signal, 15_000);
    } catch (error) {
      if (error instanceof Error && failedBeforeSend(error.cause)) return { retryAfterMs: 0 };
      throw deliveryError('telegram_unconfirmed');
    }
    const result = await response.json().catch(() => null);
    if (response.ok && result?.ok === true) return;
    if (result?.ok === false && (response.status === 429 || response.status >= 500)) {
      return { retryAfterMs: retryDelay(result) };
    }
    throw deliveryError(result?.ok === false ? 'telegram_' + response.status : 'telegram_unconfirmed');
  }
  return { id: token.split(':', 1)[0], post, send };
}

function retryDelay(result: { parameters?: { retry_after?: number } } | null) {
  const seconds = result?.parameters?.retry_after;
  return seconds && Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

export function telegramRoutineNotifier(channel: string | undefined): RoutineNotifier | undefined {
  if (!channel) return;
  const api = botApi();
  return { destination: channel, send: (run, signal) => api.send(channel, notificationText(run), signal) };
}

export function telegramDirectMessages(userId: number | undefined) {
  if (!userId) return;
  const api = botApi();
  const sender: DirectMessenger = {
    destination: 'telegram:dm:' + api.id + ':' + userId,
    send: (message, signal) => api.send(userId, message.text, signal, message.messageId)
  };
  async function poll(receive: (messageId: number, text: string) => Promise<void>, signal: AbortSignal) {
    let offset: number | undefined;
    let lastUpdate = 0;
    let backoff = 1000;
    while (!signal.aborted) {
      let retryAfter = 0;
      try {
        // Telegram may choose a new update sequence after a week idle. Its pending queue lasts at most 24 hours.
        if (Date.now() - lastUpdate >= 86_400_000) offset = undefined;
        const response = await api.post('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] }, signal, 45_000);
        const data = await response.json().catch(() => null);
        if ([401, 403, 404, 409].includes(response.status)) {
          console.warn(JSON.stringify({ event: 'telegram_dm_poll_stopped', status: response.status }));
          return;
        }
        if (!response.ok || data?.ok !== true || !Array.isArray(data.result)) {
          retryAfter = retryDelay(data);
          throw new Error('Telegram polling failed.');
        }
        // This response acknowledges the previous offset. The next one covers only updates handled below.
        offset = undefined;
        lastUpdate = Date.now();
        for (const update of data.result) {
          signal.throwIfAborted();
          if (!Number.isSafeInteger(update?.update_id)) throw new Error('Invalid Telegram update.');
          const msg = update.message;
          const fromOwner = msg?.chat?.type === 'private' && msg.chat.id === userId && msg.from?.id === userId && msg.from.is_bot === false;
          if (fromOwner && !msg.sender_chat && !msg.business_connection_id && !msg.guest_query_id
              && Number.isSafeInteger(msg.message_id) && msg.message_id > 0 && typeof msg.text === 'string' && msg.text.trim()) {
            await receive(msg.message_id, msg.text);
          }
          offset = update.update_id + 1;
        }
        backoff = 1000;
      } catch {
        if (signal.aborted) return;
        if (backoff === 1000) console.warn(JSON.stringify({ event: 'telegram_dm_poll_retry' }));
        await delay(Math.max(retryAfter, backoff), undefined, { signal }).catch(() => {});
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }
  return { sender, poll };
}
