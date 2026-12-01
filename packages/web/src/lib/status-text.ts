import { timeLimitError, type RoutineRun } from '@pipal/core/contracts';

/** A failed run's error as the chat shows it. */
export function describeRunError(error: string) {
  if (error === 'turn limit') return 'This response reached its turn limit.';
  return error === timeLimitError ? 'This response reached its time limit.' : error;
}

/** A routine's last run as its list shows it. A run that waits for a workspace decision asks for one. */
export function describeRoutineRun(run: Pick<RoutineRun, 'status' | 'reason'>) {
  if (run.status === 'waiting') return 'Waiting for approval';
  return run.reason ? run.status + ' · ' + run.reason.replaceAll('_', ' ') : run.status;
}
