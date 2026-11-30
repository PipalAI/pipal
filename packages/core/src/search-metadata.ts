import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { HostedSearchMetadata } from './contracts.ts';

// Pi commits the whole assistant message, including interrupted attempts. Keep
// Pipal's provider activity in that same write, separate from executable tool calls.
type RecordedAssistant = AssistantMessage & HostedSearchMetadata & {
  pipal?: HostedSearchMetadata & { version: number };
};

export function withSearchMetadata(message: AssistantMessage, metadata: HostedSearchMetadata): AssistantMessage {
  if (!metadata.searches?.length && !metadata.sources?.length) return message;
  const recorded: RecordedAssistant = { ...message, pipal: { version: 1, ...metadata } };
  return recorded;
}

const empty: HostedSearchMetadata = {};

export function readSearchMetadata(message?: AssistantMessage): HostedSearchMetadata {
  if (!message) return empty;
  const recorded: RecordedAssistant = message;
  if (recorded.pipal) return recorded.pipal.version === 1 ? recorded.pipal : empty;
  // Early Pipal conversations stored these fields directly on the message.
  const { searches, sources } = recorded;
  return searches || sources ? { searches, sources } : empty;
}
