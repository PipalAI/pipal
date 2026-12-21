import { contentText } from '@earendil-works/pi-ai/utils/text';
import { AssistantEntry, LiveDoc, SubmissionSettled, defineTask, type ConversationId, type EntryId, type SubmissionId, type SubmissionRecord, type TaskId, type Tx } from '@earendil-works/pi-durable';

export interface DeliveryTarget<Message> {
  destination: string;
  /** Return a delay only when the service is known not to have accepted the message. */
  send(message: Message, signal: AbortSignal): Promise<void | { retryAfterMs: number }>;
}

// Pi settles length-limited replies as done, but skips every proposed tool call in that message.
export async function readAssistant(tx: Tx, answer: EntryId) {
  const entry = await tx.entry(AssistantEntry, answer);
  const assistant = entry?.model?.find(message => message.role === 'assistant');
  const cutoff = assistant?.stopReason === 'length' ? 'Response cut short at the model’s output limit.'
    + (assistant.content.some(block => block.type === 'toolCall') ? ' Pipal skipped the tool calls in this message.' : '') : undefined;
  return { assistant, task: entry?.byTaskId, cutoff };
}

type Answer = { text: string; task?: TaskId; cutoff?: string } | { reason: string };
export async function readAnswer(tx: Tx, receipt?: SubmissionRecord): Promise<Answer & { receipt: SubmissionRecord }> {
  if (receipt?.status === 'unanswered') return { receipt, reason: receipt.reason };
  if (receipt?.type !== 'input' || receipt.status !== 'done') throw new Error('Missing terminal submission receipt.');
  const { assistant, task, cutoff } = await readAssistant(tx, receipt.answer);
  const text = assistant ? contentText(assistant.content).trim() : '';
  return { receipt, text: cutoff ? [cutoff, text].filter(Boolean).join('\n') : text, task, cutoff };
}

const first = { phase: 'send', attempt: 0 } as const;
const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;
type Phase = { phase: 'send'; attempt: number; run?: TaskId; readyAt?: number };

export function deliveryTask<Input extends { destination: string }, Message extends object>(
  name: string, target: DeliveryTarget<Message> | undefined, submissionOf: (input: Input) => SubmissionId | undefined,
  prepare: (tx: Tx, input: Input, receipt: SubmissionRecord | undefined, lastRun: TaskId | undefined, readyAt: number) => Promise<Message>
) {
  const Delivery = defineTask<Input, Phase, null>({
    name, version: 1, initial: () => first,
    phases: {
      send: async (task, runtime, ctx) => {
        if (target?.destination !== task.input.destination) return runtime.commit(() => done, ctx);
        const checkpoint = task.state.checkpoint;
        const key = 'send-' + checkpoint.attempt;
        if (task.memos?.[key]) throw Object.assign(new Error('Message delivery is unconfirmed.'), { code: 'delivery_unconfirmed' });
        let message: Message | undefined;
        const readyAt = checkpoint.readyAt ?? runtime.now();
        await runtime.commit(async tx => {
          const submission = submissionOf(task.input);
          let receipt: SubmissionRecord | undefined;
          if (submission !== undefined) {
            const { run } = await tx.doc(LiveDoc, task.conversationId);
            const active = run?.inputs.includes(submission);
            if (!active) receipt = await tx.submission(submission);
            // A retained follow-up can delay placement, and Stop can withdraw the input without ever starting it.
            if (receipt?.status === 'queued') return { status: 'sleeping', signals: [SubmissionSettled.key('reply')], checkpoint };
            // Tool rounds can change the owner. Pi settles the answer before its final afterRun hooks.
            if (run && (active || (run.afterRun && receipt?.answer && (await tx.entry(receipt.answer))?.byTaskId === run.taskId))) {
              return { status: 'waiting', on: [run.taskId], policy: 'allSettled', checkpoint: { ...checkpoint, run: run.taskId } };
            }
          }
          message = await prepare(tx, task.input, receipt, checkpoint.run, readyAt);
        }, ctx);
        if (message === undefined) return;
        // Telegram provides no idempotency key. A crash after this marker must not repeat a possibly accepted POST.
        await runtime.memo(key, true, ctx);
        const retry = await target.send(message, runtime.signal);
        if (!retry) return runtime.commit(() => done, ctx);
        if (checkpoint.attempt >= 6) throw Object.assign(new Error('Message delivery retries exhausted.'), { code: 'delivery_retries_exhausted' });
        const delay = Math.max(retry.retryAfterMs, 5000 * 2 ** checkpoint.attempt);
        await runtime.sleepUntil(runtime.now() + delay, { ...checkpoint, readyAt, attempt: checkpoint.attempt + 1 }, ctx);
      }
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
  });
  return {
    task: Delivery,
    async enqueue(tx: Tx, conversationId: ConversationId, input: Input) {
      const task = await tx.createTask(Delivery, input, { conversationId, ownership: { kind: 'conversation' }, background: true });
      const id = submissionOf(input);
      if (id !== undefined) tx.notifyQueuedInput(id, task, 'reply');
    }
  };
}
