import { expect, it } from 'vitest';
import { approvalDetails, approvalKey, approvalPark } from '../src/workspace-approval.ts';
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

it('requires a positive saved park in approval details, with or without a request time', () => {
  const details = { workspaceScope: 'a', arguments: '{}' };
  expect(approvalDetails({ ...details, requestedAt: 5, park: 2 })).toEqual({ ...details, requestedAt: 5, park: 2 });
  expect(approvalDetails({ ...details, park: 1 })).toEqual({ ...details, park: 1 });
  expect(approvalDetails(details)).toBeUndefined();
  expect(approvalDetails({ ...details, requestedAt: 5 })).toBeUndefined();
  for (const park of [0, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) expect(approvalDetails({ ...details, park })).toBeUndefined();
  expect(approvalDetails({ conversationId: 3, profile: 'developer' })).toBeUndefined();
  expect(approvalDetails({})).toBeUndefined();
});

it('rejects decisions without a valid workspace checkpoint even if the key matches its fields', () => {
  for (const checkpoint of [undefined, { workspaceScope: 'a' }, { ready: true }]) {
    expect(approvalPark(checkpoint, 'a#1')).toBeUndefined();
  }
  for (const parks of [0, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
    expect(approvalPark({ workspaceScope: 'a', parks }, `a#${parks}`)).toBeUndefined();
  }
});

it('accepts only the exact numbered key for the saved workspace and park', () => {
  const checkpoint = { workspaceScope: 'a', parks: 3 };
  expect(approvalKey('a', 3)).toBe('a#3');
  expect(approvalPark(checkpoint, 'a#3')).toEqual(checkpoint);
  expect(approvalPark({ workspaceScope: 'x#y', parks: 12 }, 'x#y#12')).toEqual({ workspaceScope: 'x#y', parks: 12 });
  for (const key of ['a', 'a#2', 'b#3', 'a#', 'a#0', 'a#03', 'a#1.5', 'a#-1', 'ab#1', 'a#99999999999999999999']) {
    expect(approvalPark(checkpoint, key)).toBeUndefined();
  }
});
