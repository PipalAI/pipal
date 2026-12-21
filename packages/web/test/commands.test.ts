import type { ConversationSummary } from '@pipal/core/contracts';
import { expect, it, vi } from 'vitest';
import { switcherItems } from '../src/lib/commands';

function chat(title: string): ConversationSummary {
  return { id: title, title, archived: false, model: 'test', thinkingLevel: null, createdAt: new Date(2026, 2, 9).getTime() };
}

it('defers hidden chats until text search and keeps their status, local date and selection', () => {
  const recent = Array.from({ length: 6 }, (_, i) => chat('Recent ' + i));
  const time = recent[0].createdAt - 1;
  const createdAt = vi.fn(() => time);
  const older = { ...chat('/settings'), archived: true, get createdAt() { return createdAt(); } };
  const choose = vi.fn();
  const search = switcherItems([{ label: 'Open settings', command: '/settings', run: vi.fn() }],
    [...recent, older], older.id, choose);
  expect(search('').map(item => item.label)).toEqual([...recent.map(row => row.title), 'Open settings']);
  expect(search('/settings').map(item => item.label)).toEqual(['Open settings']);
  expect(createdAt).not.toHaveBeenCalled();

  const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(time);
  const [item] = search('current');
  expect(item.detail).toBe('Current · Archived · ' + date);
  expect(search('archived')).toEqual([item]);
  expect(search(date.toLowerCase())).toContain(item);
  expect(createdAt).toHaveBeenCalledOnce();
  item.run();
  expect(choose).toHaveBeenCalledWith(older);
});

it('groups by the strongest match and preserves ties, substrings and subsequences', () => {
  const rows = ['P-l-a-n', 'Begin plan', 'Plan launch', 'Plan review'].map(chat);
  const search = switcherItems([
    { label: 'Plan', command: '/plan', run: vi.fn() },
    { label: 'Open plan', run: vi.fn() },
    { label: 'Plan ahead', available: false, run: vi.fn() }
  ], rows, '', vi.fn());
  expect(search('plan').map(item => item.label)).toEqual([
    'Plan', 'Open plan', 'Plan launch', 'Plan review', 'Begin plan', 'P-l-a-n'
  ]);
  expect(search('pl').map(item => item.label)).toEqual([
    'Plan launch', 'Plan review', 'Begin plan', 'P-l-a-n', 'Plan', 'Open plan'
  ]);
  expect(search('🪴')).toEqual([]);
});
