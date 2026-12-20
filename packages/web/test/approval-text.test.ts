import { expect, it } from 'vitest';
import { multilineArguments, replacement, requestedEdit } from '../src/lib/approval-text';

it('shows multiline command and content fields, ignoring unrelated edits', () => {
  const command = 'echo start\necho stop\u202e';
  const edits = [{ oldText: 'first\nsecond', newText: 'replacement' }];
  expect(multilineArguments(JSON.stringify({ command, content: 'a\nb', edits }))).toEqual([
    { name: 'command', text: 'echo start\necho stop\\u202e' },
    { name: 'content', text: 'a\nb' }
  ]);
  expect(multilineArguments('plain text')).toEqual([]);
});

it('only previews complete, bounded edit requests', () => {
  const pair = { oldText: 'a', newText: '' };
  const request = { path: 'a\u202eb', edits: [pair] };
  expect(requestedEdit(JSON.stringify(request))).toEqual({ path: '"a\\u202eb"', edits: [pair] });
  for (const input of [null, {}, { ...request, edits: [] }, { ...request, edits: [pair, null] },
    { ...request, edits: [pair, { oldText: 'x', newText: false }] }, { ...request, ...pair },
    { ...request, edits: Array(21).fill(pair) }, { ...request, path: 'a'.repeat(65536) }]) {
    expect(requestedEdit(JSON.stringify(input))).toBeUndefined();
  }
  expect(requestedEdit('plain text')).toBeUndefined();
});

it('preserves boundaries, controls and whitespace changes without splitting emoji', () => {
  expect(replacement('A😀B', 'A😁B')).toMatchObject({ prefix: 'A', find: '😀', insert: '😁', suffix: 'B' });
  expect(replacement('🇺🇸', '🇨🇺🇸')).toMatchObject({ find: '🇺🇸', insert: '🇨🇺🇸' });
  expect(replacement('a\u0300', 'a\u0301')).toMatchObject({ find: 'a\u0300', insert: 'a\u0301' });
  expect(replacement('\t', 'x')).toMatchObject({ escaped: true, find: '\\t', insert: 'x' });
  expect(replacement('abc', 'abcabc')).toMatchObject({ prefix: 'abc', find: '', insert: 'abc', suffix: '' });
  expect(replacement('a', 'a\n')).toMatchObject({ escaped: true, insert: '\\n' });
  expect(replacement('a', '\uD83D')).toMatchObject({ escaped: true, insert: '\\ud83d' });
  expect(replacement('\u202e', '\\u202e')).toMatchObject({ escaped: true, find: '', insert: '\\' });
});
