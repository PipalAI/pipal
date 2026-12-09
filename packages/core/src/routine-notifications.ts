import { contentText } from '@earendil-works/pi-ai/utils/text';
import { AssistantEntry, defineDocFamily, defineTask, type SubmissionId, type TaskId, type Tx } from '@earendil-works/pi-durable';
import { timeLimitError } from './contracts.ts';

export type RoutineNotification = {
  name: string; timezone: string; scheduledAt: number; startedAt?: number; finishedAt: number;
  status: 'completed' | 'failed' | 'stopped'; detail: string;
};

export interface RoutineNotifier {
  destination: string;
  /** Return a delay only when the service is known not to have accepted the message. */
  send(message: RoutineNotification, signal: AbortSignal): Promise<void | { retryAfterMs: number }>;
}

type Occurrence = {
  destination: string; name: string; timezone: string; scheduledAt: number; dispatchedAt: number;
} & ({ run: TaskId; submission: SubmissionId } | { error: string });

// A later occurrence can replace lastRun, or the operator can delete the routine before delivery.
// Key deadlines by generation in the conversation because Pi retires a generation's own documents when it ends.
export const RoutineDeadline = defineDocFamily<{ expired?: true }, null>({
  kind: 'pipal.routine-deadline', scope: 'conversation', family: true, history: 'latest', fork: 'initial', version: 1,
  initial: () => ({}), checkpointWhen: () => true
});

async function notification(tx: Tx, occurrence: Occurrence, expired: boolean): Promise<RoutineNotification> {
  const { name, timezone, scheduledAt, dispatchedAt } = occurrence;
  const base = { name, timezone, scheduledAt };
  if ('error' in occurrence) return { ...base, finishedAt: dispatchedAt, status: 'failed', detail: occurrence.error };
  const run = await tx.task(occurrence.run);
  const receipt = await tx.submission(occurrence.submission);
  if (run?.endedAt === undefined) throw new Error('Missing terminal routine run.');
  const timing = { ...base, ...(run.startedAt !== undefined && { startedAt: run.startedAt }), finishedAt: run.endedAt };
  if (receipt?.status === 'done' && receipt.type === 'input') {
    const answer = (await tx.entry(AssistantEntry, receipt.answer))?.model?.find(message => message.role === 'assistant');
    return { ...timing, status: 'completed', detail: answer ? contentText(answer.content).trim() : '' };
  }
  if (receipt?.status !== 'unanswered') throw new Error('Missing terminal routine receipt.');
  if (receipt.reason === 'aborted') {
    return expired
      ? { ...timing, status: 'failed', detail: timeLimitError }
      : { ...timing, status: 'stopped', detail: '' };
  }
  return { ...timing, status: 'failed', detail: receipt.reason.replaceAll('_', ' ') };
}

const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;
type Phase = { phase: 'wait' } | { phase: 'send'; attempt: number };

export function routineNotificationTask(notifier?: RoutineNotifier) {
  return defineTask<Occurrence, Phase, null>({
    name: 'pipal.routine-notification', version: 1,
    initial: input => 'run' in input ? { phase: 'wait' } : { phase: 'send', attempt: 0 },
    phases: {
      wait: (task, runtime, ctx) => runtime.commit(() => {
        if (!('run' in task.input)) throw new Error('Missing routine run.');
        return { status: 'waiting', on: [task.input.run], policy: 'allSettled', checkpoint: { phase: 'send', attempt: 0 } };
      }, ctx),
      send: async (task, runtime, ctx) => {
        if (!notifier || notifier.destination !== task.input.destination) return runtime.commit(() => done, ctx);
        const { attempt } = task.state.checkpoint;
        const key = 'send-' + attempt;
        // sendMessage has no idempotency key. A crash after the POST can lose its acknowledgment.
        if (await runtime.memo(key, ctx)) throw Object.assign(new Error('Routine notification delivery is unconfirmed.'), { code: 'delivery_unconfirmed' });
        const expired = 'run' in task.input && !!(await runtime.snapshot(RoutineDeadline, task.conversationId, String(task.input.run), ctx))?.expired;
        let result!: RoutineNotification;
        await runtime.commit(async tx => { result = await notification(tx, task.input, expired); }, ctx);
        await runtime.memo(key, true, ctx);
        const retry = await notifier.send(result, runtime.signal);
        if (!retry) return runtime.commit(() => done, ctx);
        if (attempt >= 6) throw Object.assign(new Error('Routine notification retries exhausted.'), { code: 'delivery_retries_exhausted' });
        await runtime.sleepUntil(runtime.now() + Math.max(retry.retryAfterMs, 5000 * 2 ** attempt), { phase: 'send', attempt: attempt + 1 }, ctx);
      }
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
  });
}
