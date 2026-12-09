import { contentText } from '@earendil-works/pi-ai/utils/text';
import { AssistantEntry, LiveDoc, defineTask, type SubmissionId, type TaskId, type Tx } from '@earendil-works/pi-durable';

export interface DeliveryTarget<Message> {
  destination: string;
  /** Return a delay only when the service is known not to have accepted the message. */
  send(message: Message, signal: AbortSignal): Promise<void | { retryAfterMs: number }>;
}

export async function readAnswer(tx: Tx, id: SubmissionId): Promise<{ text: string; task?: TaskId } | { reason: string }> {
  const receipt = await tx.submission(id);
  if (receipt?.status === 'unanswered') return { reason: receipt.reason };
  if (receipt?.type !== 'input' || receipt.status !== 'done') throw new Error('Missing terminal submission receipt.');
  const entry = await tx.entry(AssistantEntry, receipt.answer);
  const assistant = entry?.model?.find(message => message.role === 'assistant');
  return { text: assistant ? contentText(assistant.content).trim() : '', task: entry?.byTaskId };
}

const first = { phase: 'send', attempt: 0 } as const;
const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;
type Phase = { phase: 'wait' } | { phase: 'send'; attempt: number; run?: TaskId };

export function deliveryTask<Input extends { destination: string }, Message extends object>(
  name: string, target: DeliveryTarget<Message> | undefined, submissionOf: (input: Input) => SubmissionId | undefined,
  prepare: (tx: Tx, input: Input, lastRun?: TaskId) => Promise<Message>
) {
  return defineTask<Input, Phase, null>({
    name, version: 1, initial: () => first,
    phases: {
      // Previously saved routine deliveries can resume at this checkpoint.
      wait: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'running', checkpoint: first }), ctx),
      send: async (task, runtime, ctx) => {
        if (target?.destination !== task.input.destination) return runtime.commit(() => done, ctx);
        const checkpoint = task.state.checkpoint;
        const key = 'send-' + checkpoint.attempt;
        if (task.memos?.[key]) throw Object.assign(new Error('Message delivery is unconfirmed.'), { code: 'delivery_unconfirmed' });
        let message: Message | undefined;
        await runtime.commit(async tx => {
          const submission = submissionOf(task.input);
          if (submission !== undefined) {
            // Tool rounds can hand the same input to a successor. Sleep until its current generation finishes.
            const { run } = await tx.doc(LiveDoc, task.conversationId);
            if (run?.inputs.includes(submission)) return { status: 'waiting', on: [run.taskId], policy: 'allSettled', checkpoint: { ...checkpoint, run: run.taskId } };
          }
          message = await prepare(tx, task.input, checkpoint.run);
        }, ctx);
        if (message === undefined) return;
        // Telegram provides no idempotency key. A crash after this marker must not repeat a possibly accepted POST.
        await runtime.memo(key, true, ctx);
        const retry = await target.send(message, runtime.signal);
        if (!retry) return runtime.commit(() => done, ctx);
        if (checkpoint.attempt >= 6) throw Object.assign(new Error('Message delivery retries exhausted.'), { code: 'delivery_retries_exhausted' });
        const delay = Math.max(retry.retryAfterMs, 5000 * 2 ** checkpoint.attempt);
        await runtime.sleepUntil(runtime.now() + delay, { ...checkpoint, attempt: checkpoint.attempt + 1 }, ctx);
      }
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
  });
}
