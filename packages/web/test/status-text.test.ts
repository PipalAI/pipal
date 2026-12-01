import { describe, expect, it } from 'vitest';
import { describeRoutineRun, describeRunError } from '../src/lib/status-text';

describe('status text', () => {
  it('says that a run reached its time limit and keeps other errors', () => {
    expect(describeRunError('time limit reached')).toBe('This response reached its time limit.');
    expect(describeRunError('turn limit')).toBe('This response reached its turn limit.');
    expect(describeRunError('model error')).toBe('model error');
  });

  it('asks for a decision while a routine run waits and gives the reason a run failed', () => {
    expect(describeRoutineRun({ status: 'waiting' })).toBe('Waiting for approval');
    expect(describeRoutineRun({ status: 'failed', reason: 'time limit reached' })).toBe('failed · time limit reached');
    expect(describeRoutineRun({ status: 'failed', reason: 'restart_limit' })).toBe('failed · restart limit');
    expect(describeRoutineRun({ status: 'completed' })).toBe('completed');
  });
});
