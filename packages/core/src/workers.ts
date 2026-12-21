import type { Context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  LiveDoc, SubmissionSettled, defineDoc, defineExtension, defineSignal, defineTask, defineTool,
  type Conversation, type ConversationId, type SubmissionId, type TaskId, type ToolExecutionApi, type Tx
} from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { Chat, type Metadata } from './chat.ts';
import { readAssistant } from './message-delivery.ts';
import { RuntimeError } from './errors.ts';
import { citationNote } from './search-metadata.ts';
import { messageLimit, timeLimitError, type Delegation, type WebArtifactRef } from './contracts.ts';
import { awaitingApproval } from './workspace-approval.ts';

export type Worker = {
  child: ConversationId; owner: TaskId; generation: TaskId; title: string;
  status: 'running' | 'completed' | 'failed' | 'stopped'; prompt?: string; submission?: SubmissionId;
  waiters?: TaskId[]; stopping?: true; error?: string; artifacts?: WebArtifactRef[];
};
const Changed = defineSignal({ name: 'pipal.delegation-change', version: 1, schema: obj({}) });
const Slots = defineDoc<{ owners: TaskId[] }>({
  kind: 'pipal.delegation-slots', version: 1, scope: 'session', initial: () => ({ owners: [] }), checkpointWhen: () => true
});
const Assignment = defineDoc<{ child?: ConversationId }>({
  kind: 'pipal.delegation-assignment', version: 1, scope: 'task', initial: () => ({}), checkpointWhen: () => true
});
const handle = str({ pattern: '^[1-9][0-9]*$' });
const assignment = str({ minLength: 1, maxLength: messageLimit });

export function createWorkers(options: {
  maxWorkers: number; now(): number;
  authorize(tx: Tx, parent: ConversationId): Promise<void>;
  prepare(tx: Tx, parentId: ConversationId, parent: Metadata, child: ConversationId, title: string): Promise<void>;
  conversation(id: ConversationId): Promise<Conversation | undefined>;
  arm(child: Conversation, input: SubmissionId): Promise<void>;
  beginBudget(tx: Tx, child: ConversationId, parent: Metadata): Promise<void>;
  finishWait(parent: ConversationId): Promise<void>;
}) {
  const key = (w: Worker) => String(w.generation);
  function record(parent: Metadata | undefined, owner: TaskId) {
    const worker = parent?.delegations?.find(item => item.owner === owner);
    if (!worker) throw new Error('Delegated task record is missing.');
    return worker;
  }
  async function finish(tx: Tx, w: Worker, status: Worker['status'], error?: string) {
    w.status = status;
    delete w.prompt; delete w.stopping;
    if (error) w.error = error;
    // The specialist records references in publication order, including earlier assignments.
    const { published } = await tx.doc(Chat, w.child);
    if (published) w.artifacts = published;
    const slots = await tx.doc(Slots);
    slots.owners = slots.owners.filter(id => id !== w.owner);
    for (const waiter of w.waiters ?? []) await tx.signal(waiter, Changed, key(w), {});
    delete w.waiters;
    return { status: 'sleeping', signals: [Changed.key('next-' + key(w))], checkpoint: { phase: 'start' } } as const;
  }
  // Conversation ownership lets children survive a stopped parent response or a disconnected browser.
  // Each supervisor owns exactly one child, and durable request IDs deduplicate admission after a crash.
  const Supervisor = defineTask<null, { phase: 'start' | 'collect' }, null>({
    name: 'pipal.delegated-task', version: 1, initial: () => ({ phase: 'start' }),
    phases: {
      start: async (task, runtime, ctx) => {
        const stored = record(await runtime.snapshot(Chat, task.conversationId, ctx), task.id);
        const child = await options.conversation(stored.child);
        let input: SubmissionId | undefined;
        await runtime.commit(async tx => {
          const parent = await tx.doc(Chat, task.conversationId);
          const w = record(parent, task.id);
          if (w.stopping) return finish(tx, w, 'stopped');
          try {
            await options.authorize(tx, task.conversationId);
            if (!child || !w.prompt) throw new Error('Delegated task assignment is unavailable.');
            await options.beginBudget(tx, w.child, parent);
            input = await child.admit(tx, { type: 'input', content: w.prompt, requestId: 'delegate:' + key(w),
              whenBusy: 'reject', notify: { taskId: task.id, key: key(w) } });
          } catch (error) {
            return finish(tx, w, 'failed', error instanceof Error ? error.message : 'Delegated task admission failed.');
          }
          w.submission = input;
          delete w.prompt;
          return { status: 'sleeping', signals: [SubmissionSettled.key(key(w)), Changed.key('cancel-' + key(w))], checkpoint: { phase: 'collect' } };
        }, ctx);
        if (input && child) await options.arm(child, input);
      },
      collect: async (task, runtime, ctx) => {
        const stored = record(await runtime.snapshot(Chat, task.conversationId, ctx), task.id);
        // The durable cancellation marker and signal are committed together. A crash at any
        // point repeats the abort before collecting, including HTTP cancellations without a caller to retry.
        if (stored.stopping) await (await options.conversation(stored.child))?.abort(ctx);
        return runtime.commit(async tx => {
          const w = record(await tx.doc(Chat, task.conversationId), task.id);
          const receipt = w.submission && await tx.submission(w.submission);
          if (receipt?.answer && (await readAssistant(tx, receipt.answer)).cutoff) return finish(tx, w, 'failed');
          const reason = receipt?.status === 'unanswered' ? receipt.reason : undefined;
          return finish(tx, w, receipt?.status === 'done' ? 'completed' : w.stopping ? 'stopped' : 'failed',
            reason === 'aborted' && !w.stopping && (await tx.doc(Chat, w.child)).timeLimit ? timeLimitError : reason);
        }, ctx);
      }
    },
    abort: (task, runtime, ctx) => runtime.commit(async tx => {
      const w = record(await tx.doc(Chat, task.conversationId), task.id);
      await finish(tx, w, 'stopped');
      return { status: 'terminal', outcome: { status: 'aborted' } };
    }, ctx)
  });
  function owned(parent: Metadata, id: string) {
    const w = parent.delegations?.find(item => String(item.child) === id);
    if (!w) throw new RuntimeError(404, 'Choose a delegated task from this chat.');
    return w;
  }
  async function describe(tx: Tx, w: Worker) {
    let detail = w.error ?? '';
    let status: Delegation['status'] = w.stopping ? 'stopping' : w.status;
    if (status === 'running') {
      const live = await tx.doc(LiveDoc, w.child);
      if (awaitingApproval(live.tools)) status = 'waiting';
      detail = (live.tools ?? []).filter(t => t.status !== 'done').map(t =>
        t.name + ' (' + t.status + ')' + (t.output ? '\n' + t.output.slice(-1024) : '')).join('\n');
    } else if ((w.status === 'completed' || w.status === 'failed') && w.submission) {
      const rec = await tx.submission(w.submission);
      if (rec?.answer) {
        const { assistant, cutoff } = await readAssistant(tx, rec.answer);
        detail = assistant ? contentText(assistant.content) : '';
        // Pi keeps the beginning of long tool results, including in summary prompts.
        const links = assistant && citationNote(assistant, detail);
        if (links) detail = links.trimStart() + '\n' + detail;
        if (cutoff) {
          w.status = status = 'failed';
          detail = [cutoff, detail].filter(Boolean).join('\n');
        }
      }
    }
    if (w.artifacts?.length) detail += '\nPublished artifacts: ' + w.artifacts.map(ref => `${ref.id} (${ref.title})`).join(', ');
    return { output: [{ type: 'text' as const, text: `Task ${w.child} ${status}.${detail ? '\n' + detail : ''}` }],
      details: { conversationId: w.child, title: w.title, status, ...(w.artifacts?.length && { artifacts: w.artifacts.map(ref => ({ ...ref })) }) } };
  }
  async function assign(api: ToolExecutionApi, ctx: Context, prompt: string, id?: string) {
    if (!prompt.trim() || prompt.length > messageLimit) throw new Error('Supply a task of 1 to ' + messageLimit + ' characters.');
    return api.commit(async tx => {
      const receipt = await tx.doc(Assignment, api.taskId);
      const parent = await tx.doc(Chat, api.conversationId);
      if (receipt.child) return describe(tx, owned(parent, String(receipt.child)));
      await options.authorize(tx, api.conversationId);
      const existing = id === undefined ? undefined : owned(parent, id);
      if (existing?.status === 'running') throw new Error('Wait for the task before continuing its conversation.');
      const slots = await tx.doc(Slots);
      // Check the durable owner records before refusing a slot abandoned by an aborted supervisor.
      if (slots.owners.length >= options.maxWorkers) {
        const owners = await Promise.all(slots.owners.map(id => tx.task(id)));
        slots.owners = owners.flatMap(owner => owner && owner.state.status !== 'terminal' ? [owner.id] : []);
      }
      if (slots.owners.length >= options.maxWorkers) throw new Error('All delegated task slots are busy. Wait for a task to finish.');
      let w: Worker;
      const title = prompt.trim().slice(0, 160);
      if (existing) {
        const child = await tx.doc(Chat, existing.child);
        if (child.workspaceRevision !== (parent.routineWorkspace ?? parent).workspaceRevision) {
          throw new Error('This task belongs to an earlier workspace. Start a new delegated task.');
        }
        const next = 'next-' + key(existing);
        if (await tx.signal(existing.owner, Changed, next, {}) !== 'delivered') throw new Error('This delegated task can no longer accept a follow-up.');
        child.title = existing.title = title;
        existing.generation = api.taskId; existing.prompt = prompt; existing.status = 'running';
        delete existing.submission; delete existing.error; delete existing.artifacts;
        w = existing;
      } else {
        const owner = await tx.createTask(Supervisor, null, { conversationId: api.conversationId, ownership: { kind: 'conversation' }, background: true });
        const { id: child } = await tx.createConversation({ ownership: { kind: 'task', taskId: owner } });
        await options.prepare(tx, api.conversationId, parent, child, title);
        w = { owner, child, title, generation: api.taskId, status: 'running', prompt };
        if (!parent.delegations) parent.delegations = [];
        parent.delegations.push(w);
      }
      slots.owners.push(w.owner);
      receipt.child = w.child;
      return { output: [{ type: 'text' as const, text: `Task ${w.child} started. Continue other work; use wait_delegate to collect its result. Tasks run independently until completed or cancelled.` }],
        details: { conversationId: w.child, title: w.title, status: w.status } };
    }, ctx);
  }
  async function markCancelled(tx: Tx, w: Worker) {
    if (w.status === 'running' && !w.stopping) {
      w.stopping = true;
      await tx.signal(w.owner, Changed, 'cancel-' + key(w), {});
    }
  }
  const extension = defineExtension({ name: 'pipal.delegate', tasks: [Supervisor], tools: [
    defineTool({ name: 'delegate', replay: 'safe', callers: ['model'],
      description: 'Launch an independent task in parallel and return its ID immediately. Include context and expected result. The child shares your model and workspace, lacks your transcript and cannot schedule or delegate. Split edits by file.',
      parameters: obj({ task: assignment }), execute: ({ task }, api, ctx) => assign(api, ctx, task) }),
    defineTool({ name: 'continue_delegate', replay: 'safe', callers: ['model'],
      description: 'Follow up on a finished task in its chat and workspace. Include any new context.',
      parameters: obj({ id: handle, task: assignment }), execute: ({ id, task }, api, ctx) => assign(api, ctx, task, id) }),
    defineTool({ name: 'delegation_status', replay: 'safe', callers: ['model'],
      description: 'Check task state, tools, recent output or final answer.',
      parameters: obj({ id: handle }), execute: ({ id }, api, ctx) => api.commit(async tx => describe(tx, owned(await tx.doc(Chat, api.conversationId), id)), ctx) }),
    defineTool({ name: 'wait_delegate', replay: 'safe', callers: ['model'],
      description: 'Wait for completion instead of polling. Timeout (default 300s) leaves the task running.',
      parameters: obj({ id: handle, seconds: opt(int({ minimum: 1, maximum: 300 })) }),
      async execute({ id, seconds = 300 }, api, ctx) {
        const result = await api.commit(async tx => {
          const parent = await tx.doc(Chat, api.conversationId);
          const w = owned(parent, id);
          if (api.wake || w.status !== 'running') {
            w.waiters = w.waiters?.filter(id => id !== api.taskId);
            const wait = parent.delegationWait;
            if (wait?.tasks.some(item => item.task === api.taskId)) {
              const now = options.now();
              parent.deadline += Math.max(0, Math.min(wait.until, now) - wait.start);
              wait.tasks = wait.tasks.filter(item => item.task !== api.taskId);
              if (!wait.tasks.length) delete parent.delegationWait;
              else { wait.start = now; wait.until = Math.max(...wait.tasks.map(item => item.until)); }
            }
            return describe(tx, w);
          }
          const start = options.now(), until = start + seconds * 1000;
          if (!w.waiters) w.waiters = [];
          w.waiters.push(api.taskId);
          if (!parent.delegationWait) parent.delegationWait = { tasks: [], start, until };
          const wait = parent.delegationWait;
          wait.tasks.push({ task: api.taskId, until });
          wait.until = Math.max(wait.until, until);
          return { kind: 'sleep' as const, signals: [Changed.key(key(w))], until: api.now() + seconds * 1000 };
        }, ctx);
        if (!('kind' in result)) void options.finishWait(api.conversationId).catch(() => {});
        return result;
      }
    }),
    defineTool({ name: 'cancel_delegate', replay: 'safe', callers: ['model'],
      description: 'Cancel the current assignment. Its transcript and any running workspace services remain.',
      parameters: obj({ id: handle }),
      async execute({ id }, api, ctx) {
        await api.commit(async tx => markCancelled(tx, owned(await tx.doc(Chat, api.conversationId), id)), ctx);
        return { output: [{ type: 'text', text: 'Task cancellation acknowledged.' }] };
      }
    })
  ] });
  return { extension, async cancel(parent: Conversation, id: string, assignmentId: string, ctx: Context) {
    await parent.commit(async tx => {
      const w = owned(await tx.doc(Chat, parent.id), id);
      // A follow-up reuses the child. Compare the assignment the user saw in the same commit as the signal.
      if (key(w) !== assignmentId) throw new RuntimeError(409, 'This task has a new assignment. Review it before cancelling.');
      await markCancelled(tx, w);
    }, ctx);
  } };
}
