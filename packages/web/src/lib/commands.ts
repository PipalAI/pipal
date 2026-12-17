import type { ConversationSummary } from '@pipal/core/contracts';
import type { SwitcherItem } from './CommandSwitcher.svelte';

export type Action = { label: string; command?: string; available?: boolean; run: () => void | Promise<void> };

export function slashCommands(actions: Action[], execute: (action: Action) => void) {
  return actions.flatMap(action => action.command && action.available !== false
    ? [{ command: action.command, label: action.label, run: () => execute(action) }] : [])
    .sort((a, b) => a.command.localeCompare(b.command));
}

const chatDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

export function switcherItems(actions: Action[], rows: ConversationSummary[], selected: string,
  choose: (row: ConversationSummary) => void): SwitcherItem[] {
  const items: SwitcherItem[] = [];
  for (const row of rows) {
    items.push({ id: 'chat:' + row.id, group: 'Chats', label: row.title,
      detail: [row.id === selected ? 'Current' : '', row.archived ? 'Archived' : '', chatDate.format(row.createdAt)].filter(Boolean).join(' · '),
      run: () => choose(row) });
  }
  for (const action of actions) {
    if (action.available === false) continue;
    items.push({ id: 'action:' + (action.command ?? action.label), group: 'Actions',
      label: action.label, detail: action.command, run: action.run });
  }
  return items;
}
