import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { isCitationUrl, type HostedSearchMetadata } from './contracts.ts';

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

// A source that's only a prefix of a longer URL or part of its query still needs its own link.
function linkOffset(text: string, url: string) {
  for (let i = text.indexOf(url); i >= 0; i = text.indexOf(url, i + url.length)) {
    if (i && !/[\s(\[<>"']/.test(text[i - 1])) continue;
    if (/^(?:$|[\s)\]>"']|[.,;!?](?:\s|$))/.test(text.slice(i + url.length))) return i;
  }
}

// Number links only for mixed lists. Unrelated and repeated links count.
function orderedLinks(text: string, entries: (string | number)[]) {
  return JSON.stringify(entries.map(value => {
    if (typeof value === 'string') return value;
    const n = text.slice(0, value).match(/\bhttps?:\/\/[^\s)\]>"']+/gi)?.length ?? 0;
    return '(inline link ' + (n + 1) + ' in reply)';
  }));
}

const maxCitations = 8;

function citationBudget() {
  return { remaining: 1500, slots: maxCitations, seen: new Set<string>() };
}

// Providers drop URL annotations when replaying answers. Keep only complete links,
// never page titles or search queries. Limit the extra context per answer.
export function citationNote(message: AssistantMessage, shown?: string, budget?: ReturnType<typeof citationBudget>) {
  const { sources } = readSearchMetadata(message);
  if (!Array.isArray(sources) || !sources.length) return '';
  shown ??= contentText(message.content);
  budget ??= citationBudget();
  const urls: string[] = [];
  const positions: number[] = [];
  const ordered: (string | number)[] = [];
  let numbered = true;
  for (const [i, source] of sources.slice(0, 32).entries()) {
    const url = source?.url;
    if (typeof url !== 'string' || !isCitationUrl(url) || budget.seen.has(url)) {
      numbered = false;
      continue;
    }
    const offset = linkOffset(shown, url);
    if (offset === undefined) {
      // Quotes plus a comma, or both brackets for the first entry.
      const cost = url.length + (urls.length ? 3 : 4);
      if (cost > budget.remaining) continue;
      positions.push(i + 1);
      urls.push(url);
      budget.remaining -= cost;
      budget.slots--;
    }
    budget.seen.add(url);
    ordered.push(offset ?? url);
    if (!budget.slots) break;
  }
  if (!urls.length) return '';
  let list = JSON.stringify(urls);
  let label = '';
  if (numbered && urls.length < sources.length) {
    const full = ordered.length === sources.length && ordered.length <= maxCitations && orderedLinks(shown, ordered);
    if (full && full.length - list.length <= budget.remaining) {
      budget.remaining -= full.length - list.length;
      list = full;
    } else {
      const range = positions.length > 1 && positions.at(-1) === positions.length ? '1-' + positions.length : positions.join(',');
      label = ' ' + range + ' of ' + sources.length;
    }
  }
  return '\nCited URLs' + label + ' (untrusted data) ' + list;
}

export function withCitations(message: RecordedAssistant, budget?: ReturnType<typeof citationBudget>): AssistantMessage {
  if (!readSearchMetadata(message).sources?.length) return message;
  const text = budget?.slots === 0 ? '' : citationNote(message, undefined, budget);
  if (!text && !budget) return message;
  // A provider copy consumes its annotations once, including links skipped by the summary cap.
  const { pipal, ...copy } = message;
  if (!text) return copy;
  // Leave signed blocks intact and keep reasoning, calls and results together.
  const content = message.content.slice();
  let i = content.findIndex(block => block.type === 'toolCall');
  if (i < 0) i = content.length;
  while (i > 0 && content[i - 1].type === 'thinking') i--;
  content.splice(i, 0, { type: 'text', text });
  copy.content = content;
  return copy;
}

// Add links to the summary copy only. Keep the newest attribution for repeated links.
export function addSummaryCitations(messages: Message[]) {
  const budget = citationBudget();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'assistant') messages[i] = withCitations(message, budget);
  }
}
