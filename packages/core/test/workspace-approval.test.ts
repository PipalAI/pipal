import { expect, it } from 'vitest';
import { approvalDetails, approvalKey, approvalPark, decisionPark } from '../src/workspace-approval.ts';
import { visibleArguments } from '../src/contracts.ts';

const escape = (...units: number[]) => units.map(unit => '\\' + 'u' + unit.toString(16).padStart(4, '0')).join('');

it('shows invisible, separating and direction-changing characters as escapes without changing the JSON value', () => {
  const codes = [
    0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0xfeff,
    0x2028, 0x2029, 0xa0, 0x1680, 0x2000, 0x2005, 0x200a, 0x202f, 0x205f, 0x3000, 0x7f, 0x85, 0x9f, 0xe0041
  ];
  const command = codes.map(code => String.fromCodePoint(code)).join('|');
  const shown = visibleArguments(JSON.stringify({ command }, null, 2));
  expect(shown.hiddenCharacters).toBe(true);
  expect(shown.arguments).toMatch(/^[\x20-\x7e\n]*$/);
  expect(JSON.parse(shown.arguments)).toEqual({ command });
  for (const code of codes.slice(0, -1)) expect(shown.arguments).toContain(escape(code));
  // A character outside the Basic Multilingual Plane becomes its surrogate pair.
  expect(shown.arguments).toContain(escape(0xdb40, 0xdc41));
  expect(visibleArguments('a' + String.fromCharCode(1) + 'b\n\tc')).toEqual({ arguments: 'a' + escape(1) + 'b\n\tc', hiddenCharacters: true });
  const visible = JSON.stringify({ path: 'src/' + String.fromCodePoint(0xe9, 0x65e5, 0x672c) + ' ok', note: 'tab\tline\nend' }, null, 2);
  expect(visibleArguments(visible)).toEqual({ arguments: visible });
});

it('reads approval details with or without the time of the request and its park', () => {
  expect(approvalDetails({ workspaceScope: 'a', arguments: '{}', requestedAt: 5, park: 2 }))
    .toEqual({ workspaceScope: 'a', arguments: '{}', requestedAt: 5, park: 2 });
  expect(approvalDetails({ workspaceScope: 'a', arguments: '{}', requestedAt: 5 })).toEqual({ workspaceScope: 'a', arguments: '{}', requestedAt: 5 });
  expect(approvalDetails({ workspaceScope: 'a', arguments: '{}' })).toEqual({ workspaceScope: 'a', arguments: '{}' });
  for (const park of [-1, 1.5, '2', null]) expect(approvalDetails({ workspaceScope: 'a', arguments: '{}', park })).toEqual({ workspaceScope: 'a', arguments: '{}' });
  expect(approvalDetails({ conversationId: 3, profile: 'developer' })).toBeUndefined();
  expect(approvalDetails({})).toBeUndefined();
});

it('reads the park of a waiting call and gives each park a key of its own', () => {
  expect(approvalPark({ workspaceScope: 'a', parks: 2 })).toEqual({ workspaceScope: 'a', parks: 2 });
  // A call parked by an earlier build has no park record. Another tool's checkpoint is not one either.
  for (const checkpoint of [undefined, { workspaceScope: 'a' }, { workspaceScope: 'a', parks: 1.5 }, { ready: true }]) {
    expect(approvalPark(checkpoint)).toBeUndefined();
  }
  expect(approvalKey({ workspaceScope: 'a', parks: 3 })).toEqual({ signal: 'pipal.workspace-decision', key: 'a#3' });
});

it('reads the park that a decision key names, with park 0 for the bare workspace of an earlier build', () => {
  expect(decisionPark('a#3', 'a')).toBe(3);
  expect(decisionPark('a', 'a')).toBe(0);
  expect(decisionPark('x#y#12', 'x#y')).toBe(12);
  for (const key of ['b#3', 'a#', 'a#0', 'a#03', 'a#1.5', 'a#-1', 'ab#1', 'a#99999999999999999999']) expect(decisionPark(key, 'a')).toBeUndefined();
});
