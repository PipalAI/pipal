import { expect, it } from 'vitest';
import { multilineArguments } from '../src/lib/approval-text';

it('shows multiline command and edit content while keeping direction controls visible', () => {
  const command = 'echo start\necho stop\u202e';
  const edits = [{ oldText: 'first\nsecond', newText: 'replacement' }];
  expect(multilineArguments(JSON.stringify({ command, edits }))).toEqual([
    { name: 'command', text: 'echo start\necho stop\\u202e' },
    { name: 'edits[0].oldText', text: 'first\nsecond' }
  ]);
  expect(multilineArguments('plain text')).toEqual([]);
});
