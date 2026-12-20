import type { TranscriptContext } from '@earendil-works/pi-ai';

// Pi can append a system message announcing new tools after the tool result.
export function lastMessage(ctx: TranscriptContext) {
  return ctx.messages.findLast(message => message.role !== 'system');
}
