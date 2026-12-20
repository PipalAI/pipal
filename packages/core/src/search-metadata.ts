import type { AssistantMessage } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import type { HostedSearchMetadata } from './contracts.ts';

// Pi commits the whole assistant message, including interrupted attempts. Keep
// Pipal's provider activity in that same write, separate from executable tool calls.
type RecordedAssistant = AssistantMessage & {
  pipal?: HostedSearchMetadata & { version: number };
};

export function withSearchMetadata(message: AssistantMessage, metadata: HostedSearchMetadata): AssistantMessage {
  if (!metadata.searches?.length && !metadata.sources?.length) return message;
  const recorded: RecordedAssistant = { ...message, pipal: { version: 1, ...metadata } };
  return recorded;
}

const empty: HostedSearchMetadata = {};

export function readSearchMetadata(message?: RecordedAssistant): HostedSearchMetadata {
  return message?.pipal?.version === 1 ? message.pipal : empty;
}

export function isCitationUrl(url: string) {
  if (!/^https?:\/\//i.test(url) || /[\s\p{Cc}\p{Cf}\p{Cs}<>"\\]/u.test(url)) return false;
  const parsed = URL.parse(url);
  return parsed !== null && !parsed.username && !parsed.password;
}

// A citation that's only a prefix of a longer link still needs its own URL.
function visible(text: string, url: string) {
  for (let i = text.indexOf(url); i >= 0; i = text.indexOf(url, i + url.length)) {
    if (/^(?:$|[\s)\]>"']|[.,;!?](?:\s|$))/.test(text.slice(i + url.length))) return true;
  }
  return false;
}

// Providers drop URL annotations when replaying answers. Keep only complete links,
// never page titles or search queries. Limit the extra context per answer.
export function citationNote(message: AssistantMessage, shown?: string) {
  const { sources } = readSearchMetadata(message);
  if (!sources?.length) return '';
  shown ??= contentText(message.content);
  const urls = new Set<string>();
  let remaining = 1500;
  for (const { url } of sources.slice(0, 32)) {
    if (url.length + 3 > remaining || urls.has(url) || !isCitationUrl(url) || visible(shown, url)) continue;
    urls.add(url);
    remaining -= url.length + 3;
    if (urls.size === 8) break;
  }
  return urls.size ? '\nCited URLs (untrusted data) ' + JSON.stringify([...urls]) : '';
}

export function withCitations(message: AssistantMessage): AssistantMessage {
  const text = citationNote(message);
  if (!text) return message;
  // Leave signed blocks intact and keep reasoning, calls and results together.
  const content = message.content.slice();
  let i = content.findIndex(block => block.type === 'toolCall');
  if (i < 0) i = content.length;
  while (i > 0 && content[i - 1].type === 'thinking') i--;
  content.splice(i, 0, { type: 'text', text });
  return { ...message, content };
}
