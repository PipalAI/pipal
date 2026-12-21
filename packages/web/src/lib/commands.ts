import type { ConversationSummary } from '@pipal/core/contracts';
import type { SwitcherItem } from './CommandSwitcher.svelte';
import { chatDate } from './dates';

export type Action = { label: string; command?: string; available?: boolean; run: () => void | Promise<void> };

export const slashPrefix = /^\/[^\s/]*$/u;

export function slashCommands(actions: Action[], execute: (action: Action) => void) {
  return actions.flatMap(action => action.command && action.available !== false
    ? [{ command: action.command, label: action.label, run: () => execute(action) }] : [])
    .sort((a, b) => a.command.localeCompare(b.command));
}

// Exact names and prefixes lead. Initials and other subsequences still find longer titles.
function match(query: string, value: string) {
  const text = value.toLowerCase();
  if (text === query) return 4;
  const start = text.indexOf(query);
  if (start >= 0) return start === 0 ? 3 : 2;
  if (query.length === 1) return 0;
  let end = -1;
  for (const letter of query) {
    end = text.indexOf(letter, end + 1);
    if (end < 0) return 0;
  }
  return 1 + query.length / (end + 2);
}

// Many chats tie for the same score. Sort the distinct scores and preserve the order of ties.
function rank(needle: string, items: SwitcherItem[]) {
  const scores = new Map<number, SwitcherItem[]>();
  for (const item of items) {
    let score = match(needle, item.label);
    // Even an exact detail match only scores two.
    if (score < 2 && item.detail) score = Math.max(score, match(needle, item.detail) / 2);
    if (!score) continue;
    const tied = scores.get(score);
    if (tied) tied.push(item);
    else scores.set(score, [item]);
  }
  return Array.from(scores, ([score, items]) => ({ score, items })).sort((a, b) => b.score - a.score);
}

export function switcherItems(actions: Action[], rows: ConversationSummary[], selected: string,
  choose: (row: ConversationSummary) => void) {
  const commands: SwitcherItem[] = [];
  for (const action of actions) {
    if (action.available === false) continue;
    commands.push({ id: 'action:' + (action.command ?? action.label), group: 'Actions',
      label: action.label, detail: action.command, run: action.run });
  }

  // Adjacent chats often share a local day. Its length can change with daylight saving.
  let start = Infinity, end = -Infinity, date = '';
  function chat(row: ConversationSummary): SwitcherItem {
    const time = row.createdAt;
    if (time < start || time >= end) {
      const day = new Date(time);
      start = day.setHours(0, 0, 0, 0);
      end = day.setHours(24, 0, 0, 0);
      date = chatDate.format(time);
    }
    return { id: 'chat:' + row.id, group: 'Chats', label: row.title, createdAt: time,
      detail: (row.id === selected ? 'Current · ' : '') + (row.archived ? 'Archived · ' : '') + date,
      run: () => choose(row) };
  }

  // Only text search needs the full history, including searchable status and date labels.
  let chats: SwitcherItem[] | undefined;
  return (needle: string) => {
    if (!needle) return rows.slice(0, 6).map(chat).concat(commands);
    const groups = needle.startsWith('/') ? [commands.filter(item => item.detail?.startsWith('/'))]
      : [chats ??= rows.map(chat), commands];
    // The strongest match leads. A tie between groups keeps chats first.
    const ranked = groups.map(items => rank(needle, items));
    return ranked.sort(([a], [b]) => (b?.score ?? 0) - (a?.score ?? 0)).flat().flatMap(hit => hit.items);
  };
}
