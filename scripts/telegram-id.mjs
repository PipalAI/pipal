// Read pending /start messages without acknowledging updates or changing the receiver.
const token = process.env.PIPAL_TELEGRAM_BOT_TOKEN?.trim();
if (!token || !/^\d+:[\w-]+$/.test(token)) {
  console.error('Set PIPAL_TELEGRAM_BOT_TOKEN in the environment first.');
  process.exit(1);
}

const data = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
  redirect: 'error', signal: AbortSignal.timeout(15_000)
}).then(response => response.ok ? response.json() : null).catch(() => null);
if (data?.ok !== true || !Array.isArray(data.result)) {
  console.error('Could not read updates. Check the bot token and whether the bot already has a receiver.');
  process.exit(1);
}

let found = false;
for (const update of data.result) {
  const m = update?.message;
  if (m?.text !== '/start' || m.chat?.type !== 'private' || m.from?.is_bot !== false ||
      !Number.isSafeInteger(m.from.id) || m.from.id <= 0 || m.chat.id !== m.from.id ||
      m.sender_chat || m.business_connection_id || m.guest_query_id || !Number.isSafeInteger(m.date)) continue;
  const sent = new Date(m.date * 1000);
  if (!Number.isFinite(sent.getTime())) continue;
  console.log(`dm_user_id = ${m.from.id}  # /start at ${sent.toISOString()}`);
  found = true;
}
if (found) console.log('Only use the ID that matches the time of your own /start.');
if (data.result.length === 100) console.log('Only the oldest 100 updates are visible. If yours is missing, try again after they expire or use a fresh bot.');
else if (!found) console.log('No pending private /start found. Send /start to your bot in a private chat and try again.');
