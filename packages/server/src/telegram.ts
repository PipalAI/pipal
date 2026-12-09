import type { RoutineNotification, RoutineNotifier } from '@pipal/core';

function notificationText(run: RoutineNotification) {
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: run.timezone, day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'shortOffset'
  });
  const lines = [run.name + ' · ' + run.status, 'Scheduled ' + clock.format(run.scheduledAt)];
  if (run.startedAt !== undefined) lines.push('Started ' + clock.format(run.startedAt));
  lines.push('Finished ' + clock.format(run.finishedAt) + ' (' + run.timezone + ')');
  if (run.detail) lines.push('', run.detail);
  const text = lines.join('\n').toWellFormed();
  return text.length <= 4096 ? text : text.slice(0, 4095).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…';
}

const connectionFailures = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
function deliveryError(code: string) {
  // Fetch errors and Telegram error descriptions can contain request details, including a bot token.
  return Object.assign(new Error('Telegram routine notification failed.'), { code });
}

export function telegramRoutineNotifier(channel: string | undefined): RoutineNotifier | undefined {
  if (!channel) return;
  const token = process.env.PIPAL_TELEGRAM_BOT_TOKEN?.trim();
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error('Set PIPAL_TELEGRAM_BOT_TOKEN to the BotFather token for telegram.routine_channel.');
  }
  return {
    destination: channel,
    async send(run, signal) {
      let response: Response;
      try {
        response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
          method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: channel, text: notificationText(run), link_preview_options: { is_disabled: true } })
        });
      } catch (error) {
        const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
        if (cause?.code && connectionFailures.has(cause.code)) return { retryAfterMs: 0 };
        throw deliveryError('telegram_unconfirmed');
      }
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok === true) return;
      if (response.status === 429 || (response.status >= 500 && result?.ok === false)) {
        const seconds = result?.parameters?.retry_after;
        return { retryAfterMs: Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 0 };
      }
      throw deliveryError(result?.ok === false ? 'telegram_' + response.status : 'telegram_unconfirmed');
    }
  };
}
