import { expect, it } from 'vitest';
import { toolOutcome, toolPurpose, toolText } from '../src/lib/tool-summary';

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

it('keeps diagnostic markers and error matches on their own lines', () => {
  expect(toolOutcome('bash', 'Error:\nnext\nlast', true)).toBe('last');
  expect(toolOutcome('bash', 'ignored\nTypeError:\tbad input\nlast', true)).toBe('TypeError: bad input');
  expect(toolOutcome('read', '<harness>\n[warn] first\n[error] second\n</harness>', false)).toBe('second');
  expect(toolOutcome('bash', 'prefix<harness>\n[error] text\n</harness>', true)).toBe('</harness>');
  expect(toolOutcome('bash', ' {\n];\n<harness>\n[warn] ignored\n</harness>', false)).toBe('{');
});

it('summarizes fallback web calls by query or page and retains failures', () => {
  expect(toolPurpose('search_public_web', '{"query":"city rail timetable"}')).toBe('city rail timetable');
  expect(toolPurpose('read_url', '{"url":"https://rail.example/timetable"}')).toBe('https://rail.example/timetable');
  expect(toolOutcome('search_public_web', '{"results":[{"title":"Timetable"}]}', false)).toBe('');
  expect(toolOutcome('search_public_web', '{"results":[]}', false)).toBe('No results');
  expect(toolPurpose('read_url', '{"url":"https://user:pass@example.org/"}')).toBe('');
  expect(toolOutcome('read_url', '{"content":"Timetable"}', false)).toBe('');
  expect(toolOutcome('search_public_web', 'Exa rate limit reached.', true)).toBe('Exa rate limit reached.');
});

it('truncates after folding whitespace and escaping hidden characters on long lines', () => {
  expect(toolOutcome('read', 'start' + ' '.repeat(500) + 'end', false)).toBe('start end');
  const text = '\u001b[32m' + 'x'.repeat(132) + '\u200b' + 'y'.repeat(500);
  expect(toolOutcome('bash', text, false)).toBe('x'.repeat(132) + '\\u200by…');
});
