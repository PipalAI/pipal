import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  AssistantEntry, LiveDoc, SubmissionSettled, defineDoc, defineExtension, defineSignal, defineTask, defineTool,
  type Conversation, type ConversationId, type SubmissionId, type TaskId, type ToolExecutionApi, type Tx
} from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { Chat } from './view.ts';
import { messageLimit, timeLimitError } from './contracts.ts';

type Worker = {
  child: ConversationId; owner: TaskId; profile: string; generation: TaskId;
  status: 'running' | 'completed' | 'failed' | 'stopped'; prompt?: string; submission?: SubmissionId;
  waiter?: TaskId; stopping?: true; error?: string;
};
export type { Worker };
const Changed = defineSignal({ name: 'pipal.worker-change', version: 1, schema: obj({}) });
const Slots = defineDoc<{ owners: TaskId[] }>({
  kind: 'pipal.worker-slots', version: 1, scope: 'session', initial: () => ({ owners: [] }), checkpointWhen: () => true
});
const handle = str({ description: 'Worker ID returned by start_worker.' });
const assignment = str({ minLength: 1, maxLength: messageLimit });
type Context = Parameters<ToolExecutionApi['agent']>[0];

export function createWorkers(options: {
  maxWorkers: number; now(): number;
  authorize(tx: Tx, parent: ConversationId, profile: string): Promise<void>;
  prepare(tx: Tx, parent: ConversationId, child: ConversationId, profile: string, task: string): Promise<void>;
  conversation(id: ConversationId): Promise<Conversation | undefined>;
  arm(child: Conversation, input: SubmissionId): Promise<void>;
  beginBudget(tx: Tx, child: ConversationId): Promise<void>;
  finishWait(parent: ConversationId): Promise<void>;
}) {
  const key = (w: Worker) => String(w.generation);
  async function finish(tx: Tx, w: Worker, status: Worker['status'], error?: string) {
    w.status = status;
    delete w.prompt; delete w.stopping;
    if (error) w.error = error;
    const slots = await tx.doc(Slots);
    slots.owners = slots.owners.filter(id => id !== w.owner);
    if (w.waiter) await tx.signal(w.waiter, Changed, key(w), {});
    delete w.waiter;
    return { status: 'sleeping', signals: [Changed.key('next-' + key(w))], checkpoint: { phase: 'start' } } as const;
  }
  // The conversation owns this background task, which owns the worker conversation.
  // A timed wait, browser disconnect or stopped parent response leaves both intact.
  const Supervisor = defineTask<null, {phase: 'start' | 'collect'}, null>({
    name: 'pipal.development-worker', version: 1, initial: () => ({ phase: 'start' }),
    phases: {
      start: async (task, runtime, ctx) => {
        const stored = (await runtime.snapshot(Chat, task.conversationId, ctx))?.worker;
        if (!stored) throw new Error('Worker record is missing.');
        const child = await options.conversation(stored.child);
        let input: SubmissionId | undefined;
        await runtime.commit(async tx => {
          const w = (await tx.doc(Chat, task.conversationId)).worker!;
          if (w.stopping) return finish(tx, w, 'stopped');
          try {
            await options.authorize(tx, task.conversationId, w.profile);
            if (!child || !w.prompt) throw new Error('Worker assignment is unavailable.');
            input = await child.admit(tx, { type: 'input', content: w.prompt, requestId: 'worker:' + key(w),
              whenBusy: 'reject', notify: { taskId: task.id, key: key(w) } });
          } catch (error) {
            return finish(tx, w, 'failed', error instanceof Error ? error.message : 'Worker admission failed.');
          }
          w.submission = input;
          delete w.prompt;
          await options.beginBudget(tx, w.child);
          return { status: 'sleeping', signals: [SubmissionSettled.key(key(w))], checkpoint: { phase: 'collect' } };
        }, ctx);
        if (input && child) await options.arm(child, input);
      },
      collect: (task, runtime, ctx) => runtime.commit(async tx => {
        const w = (await tx.doc(Chat, task.conversationId)).worker!;
        const receipt = w.submission && await tx.submission(w.submission);
        const reason = receipt?.status === 'unanswered' ? receipt.reason : undefined;
        return finish(tx, w, receipt?.status === 'done' ? 'completed' : w.stopping ? 'stopped' : 'failed',
          reason === 'aborted' && !w.stopping && (await tx.doc(Chat, w.child)).timeLimit ? timeLimitError : reason);
      }, ctx)
    },
    abort: (task, runtime, ctx) => runtime.commit(async tx => {
      const w = (await tx.doc(Chat, task.conversationId)).worker;
      if (w && w.owner === task.id) await finish(tx, w, 'stopped');
      return { status: 'terminal', outcome: { status: 'aborted' } };
    }, ctx)
  });
  async function owned(tx: Tx, parent: ConversationId, id: string) {
    const w = (await tx.doc(Chat, parent)).worker;
    if (!w || String(w.child) !== id) throw new Error('Choose a worker from this chat.');
    return w;
  }
  async function describe(tx: Tx, w: Worker) {
    let detail = w.error ?? '';
    if (w.status === 'running') {
      const live = await tx.doc(LiveDoc, w.child);
      detail = (live.tools ?? []).filter(t => t.status !== 'done').map(t =>
        t.name + ' (' + t.status + ')' + (t.output ? '\n' + t.output.slice(-1024) : '')).join('\n');
    } else if (w.status === 'completed' && w.submission) {
      const rec = await tx.submission(w.submission);
      const msg = rec?.status === 'done' && rec.type === 'input' && (await tx.entry(AssistantEntry, rec.answer))?.model?.[0];
      if (msg && msg.role === 'assistant') detail = contentText(msg.content);
    }
    return { output: [{ type: 'text' as const, text: `Worker ${w.child} ${w.status}.${detail ? '\n' + detail : ''}` }],
      details: { conversationId: w.child, profile: w.profile } };
  }
  async function assign(api: ToolExecutionApi, ctx: Context, prompt: string, target?: string, id?: string) {
    if (!prompt.trim()) throw new Error('Supply a worker assignment.');
    return api.commit(async tx => {
      const parent = await tx.doc(Chat, api.conversationId);
      const existing = id !== undefined ? await owned(tx, api.conversationId, id) : parent.worker;
      const profile = target ?? existing!.profile;
      await options.authorize(tx, api.conversationId, profile);
      if (existing && (existing.generation === api.taskId || id === undefined)) return describe(tx, existing);
      if (existing?.status === 'running') throw new Error('Wait for the worker before continuing its conversation.');
      const slots = await tx.doc(Slots);
      if (slots.owners.length >= options.maxWorkers) {
        const owners = await Promise.all(slots.owners.map(id => tx.task(id)));
        slots.owners = owners.flatMap(owner => owner && owner.state.status !== 'terminal' ? [owner.id] : []);
      }
      if (slots.owners.length >= options.maxWorkers) throw new Error('All development workers are busy.');
      if (existing) {
        const next = 'next-' + key(existing);
        existing.generation = api.taskId; existing.prompt = prompt; existing.status = 'running';
        delete existing.submission; delete existing.error;
        slots.owners.push(existing.owner);
        await tx.signal(existing.owner, Changed, next, {});
      } else {
        const owner = await tx.createTask(Supervisor, null, { conversationId: api.conversationId, ownership: { kind: 'conversation' }, background: true });
        const { id: child } = await tx.createConversation({ ownership: { kind: 'task', taskId: owner } });
        await options.prepare(tx, api.conversationId, child, profile, prompt);
        slots.owners.push(owner);
        parent.worker = { owner, child, profile, generation: api.taskId, status: 'running', prompt };
      }
      const w = parent.worker!;
      return { output: [{ type: 'text' as const, text: `Worker ${w.child} started. Use wait_worker to collect its result.` }],
        details: { conversationId: w.child, profile: w.profile } };
    }, ctx);
  }
  return defineExtension({ name: 'pipal.workers', tasks: [Supervisor], tools: [
    defineTool({ name: 'start_worker', replay: 'safe', callers: ['model'],
      description: 'Start the development worker for this chat. It inherits the selected project and keeps running across waits. Returns its ID. An existing worker is returned with its current status.',
      parameters: obj({ profile: str(), task: assignment }),
      execute: ({ profile, task }, api, ctx) => assign(api, ctx, task, profile) }),
    defineTool({ name: 'continue_worker', replay: 'safe', callers: ['model'],
      description: 'Give a finished worker a follow-up in the same conversation and checkout.',
      parameters: obj({ id: handle, task: assignment }),
      execute: ({ id, task }, api, ctx) => assign(api, ctx, task, undefined, id) }),
    defineTool({ name: 'worker_status', replay: 'safe', callers: ['model'],
      description: 'Inspect a worker’s current tools, recent output or final answer.',
      parameters: obj({ id: handle }),
      execute: ({ id }, api, ctx) => api.commit(async tx => describe(tx, await owned(tx, api.conversationId, id)), ctx) }),
    defineTool({ name: 'wait_worker', replay: 'safe', callers: ['model'],
      description: 'Wait up to five minutes by default. Completion wakes this call immediately. After a wait timeout the worker continues and you can wait again.',
      parameters: obj({ id: handle, seconds: opt(int({ minimum: 1, maximum: 300 })) }),
      async execute({ id, seconds = 300 }, api, ctx) {
        const result = await api.commit(async tx => {
          const parent = await tx.doc(Chat, api.conversationId);
          const w = await owned(tx, api.conversationId, id);
          if (api.wake || w.status !== 'running') {
            if (w.waiter === api.taskId) delete w.waiter;
            if (parent.workerWait?.task === api.taskId) {
              parent.deadline += Math.max(0, Math.min(parent.workerWait.until, options.now()) - parent.workerWait.start);
              delete parent.workerWait;
            }
            return describe(tx, w);
          }
          const start = options.now(), until = start + seconds * 1000;
          w.waiter = api.taskId;
          parent.workerWait = { task: api.taskId, start, until };
          return { kind: 'sleep' as const, signals: [Changed.key(key(w))], until: api.now() + seconds * 1000 };
        }, ctx);
        if (!('kind' in result)) void options.finishWait(api.conversationId).catch(() => {});
        return result;
      }
    }),
    defineTool({ name: 'stop_worker', replay: 'safe', callers: ['model'],
      description: 'Stop the worker’s current assignment. Managed development services keep running.',
      parameters: obj({ id: handle }),
      async execute({ id }, api, ctx) {
        const child = await api.commit(async tx => {
          const w = await owned(tx, api.conversationId, id);
          if (w.status === 'running') { w.stopping = true; return w.child; }
        }, ctx);
        if (child) await (await options.conversation(child))?.abort(ctx);
        return { output: [{ type: 'text', text: 'Worker stop acknowledged.' }] };
      }
    })
  ] });
}
