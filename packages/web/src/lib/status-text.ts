import { modelFailureReasons, timeLimitError, type ChatCompaction, type ModelFailureReason, type RetrySchedule, type RoutineRun } from '@pipal/core/contracts';

const retryTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });

export function describeRetry(retry: RetrySchedule, attempt: number, action = 'Retrying the model request') {
  return `${action} at ${retryTime.format(retry.at)} (attempt ${attempt + 1}). ${modelFailureReasons[retry.reason]}`;
}

export function describeCompaction(task: ChatCompaction) {
  const background = !task.blocking && task.trigger !== 'manual';
  if (task.retry) return describeRetry(task.retry, task.attempt, background ? 'Retrying the background summary' : 'Retrying the summary');
  const activity = background ? 'Summarizing earlier messages in the background' : 'Summarizing earlier messages';
  return activity + (task.attempt > 1 ? ` (attempt ${task.attempt})…` : '…');
}

/** A failed run's error as the chat shows it. */
export function describeRunError(error: string, reason?: ModelFailureReason) {
  if (error === 'model error' && reason) return modelFailureReasons[reason];
  if (error === 'turn limit') return 'This response reached its turn limit.';
  return error === timeLimitError ? 'This response reached its time limit.' : error;
}

/** A routine's last run as its list shows it. A run that waits for a workspace decision asks for one. */
export function describeRoutineRun(run: Pick<RoutineRun, 'status' | 'reason'>) {
  if (run.status === 'waiting') return 'Waiting for approval';
  return run.reason ? run.status + ' · ' + run.reason.replaceAll('_', ' ') : run.status;
}
