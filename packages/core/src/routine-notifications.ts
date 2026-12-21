import { LiveDoc, defineDocFamily, type SubmissionId, type TaskId, type Tx } from '@earendil-works/pi-durable';
import { timeLimitError } from './contracts.ts';
import { deliveryTask, readAnswer, type DeliveryTarget } from './message-delivery.ts';

export type RoutineNotification = {
  name: string; timezone: string; scheduledAt: number; startedAt?: number; finishedAt: number;
  status: 'completed' | 'failed' | 'stopped'; detail: string;
};

export type RoutineNotifier = DeliveryTarget<RoutineNotification>;

type Occurrence = {
  destination: string; name: string; timezone: string; scheduledAt: number; dispatchedAt: number;
} & ({ run: TaskId; submission: SubmissionId } | { error: string });

// A later occurrence can replace lastRun, or the operator can delete the routine before delivery.
// Key deadlines by generation in the conversation because Pi retires a generation's own documents when it ends.
export const RoutineDeadline = defineDocFamily<{ expired?: true }, null>({
  kind: 'pipal.routine-deadline', scope: 'conversation', family: true, history: 'latest', fork: 'initial', version: 1,
  initial: () => ({}), checkpointWhen: () => true
});

async function notification(tx: Tx, occurrence: Occurrence, lastRun?: TaskId): Promise<RoutineNotification> {
  const { name, timezone, scheduledAt, dispatchedAt } = occurrence;
  const base = { name, timezone, scheduledAt };
  if ('error' in occurrence) return { ...base, finishedAt: dispatchedAt, status: 'failed', detail: occurrence.error };
  const run = await tx.task(occurrence.run);
  if (!run) throw new Error('Missing routine run.');
  const answer = await readAnswer(tx, occurrence.submission);
  let finalId = lastRun ?? run.id;
  if ('text' in answer) finalId = answer.task ?? finalId;
  else {
    const { runFailure } = await tx.doc(LiveDoc, run.conversationId);
    if (runFailure?.inputs.includes(occurrence.submission)) finalId = runFailure.taskId;
  }
  const final = finalId === run.id ? run : await tx.task(finalId);
  if (final?.endedAt === undefined) throw new Error('Missing terminal routine run.');
  const timing = { ...base, ...(run.startedAt !== undefined && { startedAt: run.startedAt }), finishedAt: final.endedAt };
  if ('text' in answer) return { ...timing, status: answer.cutoff ? 'failed' : 'completed', detail: answer.text };
  if (answer.reason === 'aborted') {
    const expired = (await tx.doc(RoutineDeadline, run.conversationId, String(finalId), null)).expired;
    return expired
      ? { ...timing, status: 'failed', detail: timeLimitError }
      : { ...timing, status: 'stopped', detail: '' };
  }
  return { ...timing, status: 'failed', detail: answer.reason.replaceAll('_', ' ') };
}

export function routineNotificationTask(notifier?: RoutineNotifier) {
  return deliveryTask('pipal.routine-notification', notifier,
    (input: Occurrence) => 'submission' in input ? input.submission : undefined, notification);
}
