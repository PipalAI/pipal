import { expect, it } from 'vitest';
import { toolOutcome, toolText } from '../src/lib/tool-summary';

it('keeps ordinary lines and Windows line endings separate from progress rewrites', () => {
  expect(toolText('abcdef\r1234\rXY')).toBe('XY34ef');
  expect(toolText('start\r\n0%\r10%\r\nplain\n\r10%\r100%\rend\r')).toBe('start\n10%\nplain\nend%');
  expect(toolText('one\r\ntwo\r\n')).toBe('one\ntwo\n');
  expect(toolText('a\r\rb\n\r\nend\r')).toBe('b\n\nend');
});

it('previews the first useful file line or last useful command line', () => {
  const output = 'first\nsecond\n\u001b[32mlast\u001b[0m\n';
  expect(toolOutcome('read', output, false)).toBe('first');
  expect(toolOutcome('bash', output, false)).toBe('last');
  expect(toolOutcome('read', '{\n' + output, false)).toBe('first');
  expect(toolOutcome('read', '{\n  "keys": [\n  ]\n}', false)).toBe('"keys": [');
  expect(toolOutcome('read', '\n{\n  }', false)).toBe('{');
  expect(toolOutcome('powershell', output + '});', false)).toBe('last');
});

it('keeps harness diagnostics out of successful previews and prioritizes actionable errors', () => {
  const output = 'fatal: unavailable\nlast\n<harness>\n[error] ';
  expect(toolOutcome('bash', output + 'warning\n</harness>\n', false)).toBe('last');
  expect(toolOutcome('bash', output + 'Timed out.\n</harness>', true)).toBe('Timed out.');
  expect(toolOutcome('bash', output + 'Project command exited with code 1.\n</harness>', true)).toBe('fatal: unavailable');
});
