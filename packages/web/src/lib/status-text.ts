import { modelFailureReasons, timeLimitError, type ChatCompaction, type Delegation, type ModelFailureReason, type RetrySchedule, type RoutineRun } from '@pipal/core/contracts';

function waitLabel(retry: RetrySchedule, now: number) {
  // A client clock behind the host still shows the scheduled window, not the skew.
  const seconds = Math.ceil((retry.at - Math.max(now, retry.from)) / 1000);
  if (seconds <= 0) return 'now';
  return `in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

export function describeRetry(retry: RetrySchedule, attempt: number, action: string, now: number) {
  return `${action} ${waitLabel(retry, now)} (attempt ${attempt + 1}). ${modelFailureReasons[retry.reason]}`;
}

export function describeCompaction(task: ChatCompaction, now = Date.now()) {
  const background = !task.blocking && task.trigger !== 'manual';
  if (task.retry) return describeRetry(task.retry, task.attempt, background ? 'Retrying the background summary' : 'Retrying the summary', now);
  const activity = background ? 'Summarizing earlier messages in the background' : 'Summarizing earlier messages';
  return activity + (task.attempt > 1 ? ` (attempt ${task.attempt})…` : '…');
}

/** A failed run's error as the chat shows it. */
export function describeRunError(error: string, reason?: ModelFailureReason) {
  if (error === 'model error' && reason) return modelFailureReasons[reason];
  if (error === 'turn limit') return 'This response reached its turn limit.';
  return error === timeLimitError ? 'This response reached its time limit.' : error;
}

export function describeStoppedResponse(tasks: Delegation[] = []) {
  const parts = ['Response stopped'];
  for (const status of ['running', 'waiting', 'stopping'] as const) {
    const count = tasks.filter(task => task.status === status).length;
    if (count) parts.push(`${count} delegated task${count === 1 ? '' : 's'} ${status === 'waiting' ? 'waiting for approval' : status}`);
  }
  return parts.join(' · ');
}

/** A routine's last run as its list shows it. A run that waits for a workspace decision asks for one. */
export function describeRoutineRun(run: Pick<RoutineRun, 'status' | 'reason' | 'failureReason'>) {
  if (run.status === 'waiting') return 'Waiting for approval';
  if (run.failureReason) return 'failed · ' + modelFailureReasons[run.failureReason];
  return run.reason ? run.status + ' · ' + run.reason.replaceAll('_', ' ') : run.status;
}
