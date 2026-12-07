import type { Message, UserMessage } from '@earendil-works/pi-ai';

function requestTimeContext(timestamp: number) {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return;
  const time = new Date(timestamp);
  if (!Number.isFinite(time.getTime())) return;
  return `<pipal_request_time>\nRequest received at ${time.toISOString()} (UTC). This is the fixed request time, not a live clock.\n</pipal_request_time>`;
}

/** Request-only context: old messages retain their original, cache-stable time. */
export function withRequestTimes(messages: readonly Message[]): readonly Message[] {
  return messages.map(message => {
    if (message.role !== 'user') return message;
    const context = requestTimeContext(message.timestamp);
    if (!context) return message;
    return {
      ...message,
      content: [{ type: 'text' as const, text: context }, ...(typeof message.content === 'string'
        ? [{ type: 'text' as const, text: message.content }] : message.content)]
    };
  });
}

/** Local echo displays the user's text rather than request-only context. */
export function withoutRequestTime(message: UserMessage): UserMessage['content'] {
  const content = message.content;
  const first = Array.isArray(content) && content[0];
  return first && first.type === 'text' && first.text === requestTimeContext(message.timestamp)
    ? content.slice(1) : content;
}
