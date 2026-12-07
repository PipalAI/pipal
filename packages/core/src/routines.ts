import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import {
  LiveDoc, defineDoc, defineSignal, defineTask, type Conversation, type ConversationId, type Harness, type SubmissionId,
  type TaskId, type Tx
} from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { messageLimit, sameSchedule, timeLimitError, type Routine, type RoutineGroup, type RoutineInput, type RoutineRun } from './contracts.ts';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { dueOccurrence, nextOccurrence } from './routine-schedule.ts';
import { Chat, topLevelConversations } from './view.ts';
import { awaitingApproval } from './workspace-approval.ts';

// A routine stored before revisions has none, and reads as revision 1. `timeLimit` records that the run deadline ended the run.
type StoredRoutine = Omit<Routine, 'lastRun' | 'revision'> & {
  revision?: number;
  lastRun: { scheduledAt: number; submissionId?: SubmissionId; error?: string; timeLimit?: true } | null;
};
type RoutineState = { items: StoredRoutine[]; alarm?: { id: TaskId; at: number } };
// A change stores a delta, so a dispatch records its receipt without writing every prompt again.
const Routines = defineDoc<RoutineState>({
  kind: 'pipal.routines', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ items: [] }), checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32
});
const Changed = defineSignal({ name: 'pipal.routines-changed', version: 1, schema: obj({}) });
const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;
const retryMs = 5000;
const routineLimit = 50;

function earliest(state: RoutineState) {
  let first: StoredRoutine | undefined;
  for (const item of state.items) {
    if (item.nextRunAt !== null && item.nextRunAt < (first?.nextRunAt ?? Infinity)) first = item;
  }
  return first;
}
function find(state: RoutineState, id: string) {
  // UUIDs compare without regard to case.
  const item = state.items.find(item => item.id === id.toLowerCase());
  if (!item) throw new RuntimeError(404, 'Routine not found in this chat.');
  return item;
}
/** A change of a routine's definition or state, which an editor that loaded an earlier revision must not overwrite. */
function revise(item: StoredRoutine) {
  item.revision = (item.revision ?? 1) + 1;
}
function validate(input: RoutineInput) {
  if (!input.name.trim() || input.name.length > 160) throw new RuntimeError(400, 'Use a routine name of 1 to 160 characters.');
  if (!input.prompt.trim() || input.prompt.length > messageLimit) throw new RuntimeError(400, `Supply a prompt of 1 to ${messageLimit} characters.`);
  return { name: input.name.trim(), prompt: input.prompt, schedule: input.schedule };
}
/** The inputs of a chat's run while it waits for a workspace decision, in the chat or in a specialist it runs. */
async function waitingInputs(tx: Tx, id: ConversationId): Promise<ReadonlySet<SubmissionId>> {
  const read = (child: ConversationId) => tx.doc(LiveDoc, child);
  const live = await read(id);
  if (!live.run) return new Set();
  if (await awaitingApproval(read, id)) return new Set(live.run.inputs);
  for (const child of (await tx.doc(Chat, id)).delegations ?? []) {
    if (child.waiters?.some(waiter => live.tools?.some(tool => tool.taskId === waiter && tool.status === 'sleeping'))
        && await awaitingApproval(read, child.child)) return new Set(live.run.inputs);
  }
  return new Set();
}
async function present(tx: Tx, item: StoredRoutine, waiting: ReadonlySet<SubmissionId>): Promise<Routine> {
  let lastRun: RoutineRun | null = null;
  const last = item.lastRun;
  if (last) {
    const receipt = last.submissionId === undefined ? undefined : await tx.submission(last.submissionId);
    // The run deadline aborts a run as Stop does, so the routine keeps whether the deadline ended it.
    const aborted = receipt?.status === 'unanswered' && receipt.reason === 'aborted';
    const reason = aborted && last.timeLimit ? timeLimitError : receipt?.status === 'unanswered' ? receipt.reason : last.error;
    const status = receipt?.status === 'done' ? 'completed'
      : receipt?.status === 'unanswered' ? reason === 'aborted' ? 'stopped' : 'failed'
      : !receipt ? 'failed' : waiting.has(receipt.id) ? 'waiting' : 'running';
    const entry = receipt?.answer ?? receipt?.entry;
    lastRun = { scheduledAt: last.scheduledAt, status, ...(reason && { reason }), ...(entry && { messageId: entry + '.0' }) };
  }
  return { ...item, revision: item.revision ?? 1, schedule: { ...item.schedule }, lastRun };
}

/** Whether a chat has a routines document. Reading one never creates it, while `tx.doc()` does. */
export async function hasRoutines(harness: Harness, id: ConversationId) {
  return (await harness.snapshot(Routines, id, context)) !== undefined;
}
/**
 * A chat's routines. A run that waits for a workspace decision is read from the chat's live state.
 * Reading snapshots first leaves a chat without a routines document untouched.
 */
export async function listRoutines(harness: Harness, id: ConversationId) {
  const state = await harness.snapshot(Routines, id, context);
  if (!state?.items.length) return [];
  return harness.commit(async tx => {
    const waiting = await waitingInputs(tx, id);
    return Promise.all(state.items.map(item => present(tx, item, waiting)));
  }, context);
}
export async function listWorkspaceRoutines(harness: Harness) {
  const groups: RoutineGroup[] = [];
  for await (const id of topLevelConversations(harness)) {
    const routines = await listRoutines(harness, id);
    const meta = routines.length ? await harness.snapshot(Chat, id, context) : undefined;
    if (meta) groups.push({ conversationId: String(id), title: meta.title, archived: meta.archived, routines });
  }
  return groups;
}

type Admit = (tx: Tx, item: RoutineInput & { id: string }, scheduledAt: number) => Promise<SubmissionId>;
export function createRoutines(options: {
  conversation: (id: ConversationId) => Promise<Conversation | undefined>;
  writable: (id: string) => Promise<Conversation>;
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  prepare: (conv: Conversation) => Promise<Admit | null>;
  armDeadline: (conv: Conversation, id: SubmissionId) => Promise<void>;
}) {
  // One background alarm per chat. Editing or pausing wakes the superseded alarm, even if the
  // host dies during the change. An already-woken invocation checks its identity in the dispatch commit.
  const Alarm = defineTask<{ at: number }, { phase: 'wait' } | { phase: 'dispatch' }, null>({
    name: 'pipal.routine-alarm', version: 1, initial: () => ({ phase: 'wait' }),
    phases: {
      wait: (task, runtime, ctx) => runtime.commit(() => ({
        status: 'sleeping', until: task.input.at, signals: [Changed.key('changed')], checkpoint: { phase: 'dispatch' }
      }), ctx),
      dispatch: (task, runtime, ctx) => options.exclusive(async () => {
        // Only a top-level chat has routines, and it keeps its ownership.
        const conv = (await options.conversation(task.conversationId))!;
        const admit = await options.prepare(conv);
        let submissionId: SubmissionId | undefined;
        const attempt = (failure?: unknown) => runtime.commit(async tx => {
          submissionId = undefined;
          const state = await tx.doc(Routines, conv.id);
          if (state.alarm?.id !== task.id) return done;
          const now = runtime.now();
          const retry = { status: 'sleeping', until: now + retryMs, checkpoint: { phase: 'dispatch' } } as const;
          if (!admit) return retry;
          const item = earliest(state);
          const due = item?.nextRunAt;
          if (item && due != null && due <= now) {
            if (failure === undefined) {
              const { scheduledAt, nextRunAt } = dueOccurrence(item.schedule, due, now);
              try {
                submissionId = await admit(tx, item, scheduledAt);
                item.lastRun = { scheduledAt, submissionId };
              } catch (error) {
                // A running chat admits nothing before its current run task ends. A full host is polled.
                if (error instanceof AdmissionBusy) {
                  return error.runTask === undefined ? retry
                    : { status: 'waiting', on: [error.runTask], policy: 'any', checkpoint: { phase: 'dispatch' } } as const;
                }
                if (!(error instanceof RuntimeError)) throw error;
                item.lastRun = { scheduledAt, error: error.message };
              }
              item.nextRunAt = nextRunAt;
              if (nextRunAt === null) { item.state = 'finished'; revise(item); }
            } else {
              item.lastRun = { scheduledAt: due, error: failure instanceof RuntimeError ? failure.message : 'Pipal could not send this prompt.' };
              // Skip to the next occurrence. A schedule whose times cannot be calculated pauses.
              let next: number | null = null;
              if (item.schedule.kind === 'cron') try { next = nextOccurrence(item.schedule, now); } catch { /* Paused below. */ }
              item.nextRunAt = next;
              if (next === null) { item.state = item.schedule.kind === 'once' ? 'finished' : 'paused'; revise(item); }
            }
          }
          // Admission, its receipt, the next alarm and retiring this task are a single Pi commit.
          delete state.alarm;
          await rearm(tx, conv.id, state);
          return done;
        }, ctx);
        try { await attempt(); }
        catch (error) {
          // Closing leaves the task for the next start.
          if (runtime.signal.aborted) throw error;
          // The failed commit rolled back. Record the failure on the due routine, so the chat keeps an alarm for the others.
          runtime.report(error);
          await attempt(error);
        }
        if (submissionId) await options.armDeadline(conv, submissionId);
      })
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
  });

  async function rearm(tx: Tx, conversationId: ConversationId, state: RoutineState) {
    // A faulted alarm never wakes. Replace it, even when the time is unchanged.
    if (state.alarm && (await tx.task(state.alarm.id))?.state.status === 'terminal') delete state.alarm;
    const at = earliest(state)?.nextRunAt ?? undefined;
    if (at === state.alarm?.at) return;
    if (state.alarm) await tx.signal(state.alarm.id, Changed, 'changed', {});
    if (at === undefined) delete state.alarm;
    else {
      const id = await tx.createTask(Alarm, { at }, { conversationId, ownership: { kind: 'conversation' }, background: true });
      state.alarm = { id, at };
    }
  }
  async function change(chat: string, apply: (state: RoutineState, archived: boolean) => StoredRoutine | undefined) {
    const conv = await options.writable(chat);
    return conv.commit(async tx => {
      const state = await tx.doc(Routines, conv.id);
      const item = apply(state, (await tx.doc(Chat, conv.id)).archived);
      const result = item && await present(tx, item, await waitingInputs(tx, conv.id));
      await rearm(tx, conv.id, state);
      return result;
    }, context);
  }
  function checkActive(archived: boolean) {
    if (archived) throw new RuntimeError(409, 'Restore this chat before scheduling a prompt.');
  }
  return {
    extension: { name: 'pipal.routines', tasks: [Alarm] },
    /** Pause the routines of an archived chat. Only for a chat with routines (`hasRoutines()`): this creates the document. */
    async archive(tx: Tx, id: ConversationId) {
      const state = await tx.doc(Routines, id);
      for (const item of state.items) {
        if (item.state === 'active') { item.state = 'paused'; item.nextRunAt = null; revise(item); }
      }
      await rearm(tx, id, state);
    },
    /**
     * The run deadline ended the run of `inputs`. A routine whose run it was reports the time limit.
     * Only for a chat with routines (`hasRoutines()`): this creates the document.
     */
    async timeLimit(tx: Tx, id: ConversationId, inputs: readonly SubmissionId[]) {
      for (const item of (await tx.doc(Routines, id)).items) {
        if (item.lastRun?.submissionId !== undefined && inputs.includes(item.lastRun.submissionId)) item.lastRun.timeLimit = true;
      }
    },
    async create(chat: string, input: RoutineInput, id: string = randomUUID()) {
      const definition = validate(input);
      const key = id.toLowerCase();
      return (await change(chat, (state, archived) => {
        const existing = state.items.find(item => item.id === key);
        if (existing) {
          if (existing.name === definition.name && existing.prompt === definition.prompt && sameSchedule(existing.schedule, definition.schedule)) return existing;
          throw new RuntimeError(409, 'This routine ID is already in use.');
        }
        checkActive(archived);
        if (state.items.length >= routineLimit) throw new RuntimeError(409, `A chat can have ${routineLimit} routines. Delete one to add another.`);
        const item: StoredRoutine = {
          ...definition, id: key, revision: 1, state: 'active', nextRunAt: nextOccurrence(input.schedule, Date.now()), lastRun: null
        };
        state.items.push(item);
        return item;
      }))!;
    },
    /** Replace a routine's definition. With `revision`, only the routine at that revision: an editor's copy that is not current is refused. */
    async edit(chat: string, id: string, input: RoutineInput, revision?: number) {
      const definition = validate(input);
      return (await change(chat, (state, archived) => {
        const item = find(state, id);
        if (revision !== undefined && revision !== (item.revision ?? 1)) {
          throw new RuntimeError(409, 'This routine changed since you opened it. Reload it and try again.', 'routine_revision_conflict');
        }
        if (!sameSchedule(item.schedule, definition.schedule)) {
          const at = nextOccurrence(definition.schedule, Date.now());
          if (item.state !== 'paused') { checkActive(archived); item.state = 'active'; item.nextRunAt = at; }
        }
        Object.assign(item, definition);
        revise(item);
        return item;
      }))!;
    },
    async setPaused(chat: string, id: string, paused: boolean) {
      return (await change(chat, (state, archived) => {
        const item = find(state, id);
        if (paused && item.state === 'active') { item.state = 'paused'; item.nextRunAt = null; revise(item); }
        if (!paused && item.state === 'paused') {
          checkActive(archived);
          // A saved one-off names a valid time, so only its passing can stop it from resuming.
          try { item.nextRunAt = nextOccurrence(item.schedule, Date.now()); }
          catch (error) { throw item.schedule.kind === 'once' ? new RuntimeError(409, 'This one-off time has passed. Edit its time to schedule it again.') : error; }
          item.state = 'active';
          revise(item);
        }
        return item;
      }))!;
    },
    async remove(chat: string, id: string) {
      await change(chat, state => {
        const { id: removed } = find(state, id);
        state.items = state.items.filter(item => item.id !== removed);
        return undefined;
      });
    }
  };
}
