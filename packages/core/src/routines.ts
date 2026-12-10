import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as context, type Context } from '@earendil-works/chord/context';
import {
  LiveDoc, defineDoc, defineExtension, defineSignal, defineTask, defineTool, type Conversation, type ConversationId, type Harness, type SubmissionId,
  type TaskId, type ToolExecutionApi, type Tx
} from '@earendil-works/pi-durable';
import { bool, int, lit, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import {
  messageLimit, sameRoutineCondition, sameSchedule, serviceNamePattern, timeLimitError,
  type Routine, type RoutineCheck, type RoutineCondition, type RoutineGroup, type RoutineInput, type RoutineRun
} from './contracts.ts';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { modelFailure } from './model-failure.ts';
import { dueOccurrence, nextOccurrence } from './routine-schedule.ts';
import { routineNotificationTask, type RoutineNotifier } from './routine-notifications.ts';
import { Chat, topLevelConversations } from './view.ts';
import { awaitingApproval } from './workspace-approval.ts';

// A routine stored before revisions has none, and reads as revision 1. `timeLimit` records that the run deadline ended the run.
type StoredRoutine = Omit<Routine, 'lastRun' | 'revision'> & {
  revision?: number;
  serviceState?: Exclude<RoutineCheck['status'], 'unavailable'>;
  lastRun: { scheduledAt: number; submissionId?: SubmissionId; error?: string; timeLimit?: true } | null;
};
type RoutineState = { items: StoredRoutine[]; alarm?: { id: TaskId; at: number } };
type ObservedCheck = { routineId: string; revision: number; dueAt: number; observation: RoutineCheck };
type AlarmCheckpoint = { phase: 'wait' } | { phase: 'dispatch'; check?: ObservedCheck };
export type RoutineServiceCheck = (condition: RoutineCondition, signal: AbortSignal) => Promise<RoutineCheck['status']>;
// A change stores a delta, so a dispatch records its receipt without writing every prompt again.
const Routines = defineDoc<RoutineState>({
  kind: 'pipal.routines', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ items: [] }), checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32
});
// The result and the mutation commit together. Recovery returns the original result even if the
// routine has since run, changed, or been deleted, rather than applying the tool a second time.
const ToolResult = defineDoc<{ text?: string }>({
  kind: 'pipal.routine-tool-result', version: 1, scope: 'task', initial: () => ({}), checkpointWhen: () => true
});
const Changed = defineSignal({ name: 'pipal.routines-changed', version: 1, schema: obj({}) });
const done = { status: 'terminal', outcome: { status: 'completed', result: null } } as const;
const retryMs = 5000;
const routineLimit = 50;
const timezone = str({ minLength: 1, maxLength: 128, description: 'IANA timezone, such as Asia/Kolkata or UTC.' });
const definitionFields = {
  name: str({ minLength: 1, maxLength: 160, description: 'Short name for the routine.' }),
  prompt: str({ minLength: 1, maxLength: messageLimit, description: 'Complete instructions to send to this chat when the routine runs.' }),
  schedule: union([
    obj({ kind: lit('once'), localTime: str({ minLength: 1, maxLength: 32, description: 'Future local date and time, YYYY-MM-DDTHH:mm, without an offset.' }), timezone }),
    obj({ kind: lit('cron'), expression: str({ minLength: 1, maxLength: 128, description: 'Five numeric cron fields: minute hour day-of-month month day-of-week. Daily at 7 AM: 0 7 * * *.' }), timezone })
  ]),
  condition: opt(obj({
    kind: lit('service'), name: str({ pattern: serviceNamePattern.source, description: 'One systemd service name or launchd label on the Pipal host.' }),
    scope: opt(oneOf(['system', 'user']))
  }, { description: 'With a cron schedule, check this local service on each occurrence. The first stable observation is the baseline. Run the prompt when the service becomes active or inactive.' }))
};
const handle = str({ format: 'uuid', description: 'Routine ID returned by list_routines or create_routine in this chat.' });
type Change = (state: RoutineState, archived: boolean) => StoredRoutine | undefined;
const output = (text: string) => ({ output: [{ type: 'text' as const, text }] });

function earliest(state: RoutineState) {
  let first: StoredRoutine | undefined;
  for (const item of state.items) {
    if (item.nextRunAt !== null && item.nextRunAt < (first?.nextRunAt ?? Infinity)) first = item;
  }
  return first;
}
function matchesCheck(item: StoredRoutine, check?: ObservedCheck): check is ObservedCheck {
  return check?.routineId === item.id && check.revision === (item.revision ?? 1) && check.dueAt === item.nextRunAt;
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
function validate(input: RoutineInput): RoutineInput {
  if (!input.name.trim() || input.name.length > 160) throw new RuntimeError(400, 'Use a routine name of 1 to 160 characters.');
  if (!input.prompt.trim() || input.prompt.length > messageLimit) throw new RuntimeError(400, `Supply a prompt of 1 to ${messageLimit} characters.`);
  const condition = input.condition;
  if (condition !== undefined) {
    if (input.schedule.kind !== 'cron') throw new RuntimeError(400, 'Service checks require a recurring schedule.');
    if (!condition || condition.kind !== 'service' || typeof condition.name !== 'string' || !serviceNamePattern.test(condition.name)
        || (condition.scope !== undefined && condition.scope !== 'system' && condition.scope !== 'user')) {
      throw new RuntimeError(400, 'Choose one local service name and a system or user scope.');
    }
  }
  return { name: input.name.trim(), prompt: input.prompt, schedule: input.schedule,
    ...(condition && { condition: { kind: condition.kind, name: condition.name, scope: condition.scope ?? 'system' } }) };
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
    const failure = receipt?.status === 'unanswered' && receipt.reason === 'model_error' && modelFailure(receipt.detail).reason;
    lastRun = {
      scheduledAt: last.scheduledAt, status, ...(reason && { reason }), ...(entry && { messageId: entry + '.0' }),
      ...(failure && { failureReason: failure })
    };
  }
  const { serviceState: _baseline, ...definition } = item;
  return { ...definition, revision: item.revision ?? 1, schedule: { ...item.schedule }, lastRun,
    ...(item.condition && { condition: { ...item.condition } }), ...(item.lastCheck && { lastCheck: { ...item.lastCheck } }) };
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

type Admit = (tx: Tx, item: Pick<Routine, 'id' | 'name' | 'prompt'>, scheduledAt: number) => Promise<SubmissionId>;
export function createRoutines(options: {
  enabled?: boolean;
  notifier?: RoutineNotifier;
  checkService?: RoutineServiceCheck;
  conversation: (id: ConversationId) => Promise<Conversation | undefined>;
  writable: (id: string) => Promise<Conversation>;
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  prepare: (conv: Conversation) => Promise<Admit | null>;
  armDeadline: (conv: Conversation, id: SubmissionId) => Promise<void>;
}) {
  const Notify = routineNotificationTask(options.notifier);
  // One background alarm per chat. Editing or pausing wakes the superseded alarm, even if the
  // host dies during the change. An already-woken invocation checks its identity in the dispatch commit.
  const Alarm = defineTask<{ at: number }, AlarmCheckpoint, null>({
    name: 'pipal.routine-alarm', version: 1, initial: () => ({ phase: 'wait' }),
    phases: {
      wait: (task, runtime, ctx) => runtime.commit(() => ({
        status: 'sleeping', until: task.input.at, signals: [Changed.key('changed')], checkpoint: { phase: 'dispatch' }
      }), ctx),
      async dispatch(task, runtime, ctx) {
        const snapshot = await runtime.snapshot(Routines, task.conversationId, ctx);
        const candidate = snapshot?.alarm?.id === task.id && earliest(snapshot);
        let check = options.checkService ? task.state.checkpoint.check : undefined;
        // The diagnostic can take seconds. Let chat admissions and routine edits proceed while it runs.
        if (candidate && candidate.condition && candidate.nextRunAt !== null
            && candidate.nextRunAt <= runtime.now() && !matchesCheck(candidate, check)) {
          let status: RoutineCheck['status'] = 'unavailable';
          try { status = await options.checkService?.(candidate.condition, runtime.signal) ?? 'unavailable'; }
          catch { runtime.signal.throwIfAborted(); }
          runtime.signal.throwIfAborted();
          check = { routineId: candidate.id, revision: candidate.revision ?? 1, dueAt: candidate.nextRunAt,
            observation: { status, checkedAt: runtime.now() } };
        }
        await options.exclusive(async () => {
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
              let lastRun: StoredRoutine['lastRun'] = null;
              if (failure === undefined) {
                const { scheduledAt, nextRunAt } = dueOccurrence(item.schedule, due, now);
                let prompt = item.prompt;
                let shouldRun = true;
                if (item.condition) {
                  // An edit can leave the alarm time unchanged while replacing the condition or due routine.
                  if (!matchesCheck(item, check)) return retry;
                  item.lastCheck = check.observation;
                  const { status, checkedAt } = check.observation;
                  shouldRun = status !== 'unavailable' && item.serviceState !== undefined && item.serviceState !== status;
                  if (shouldRun) {
                    prompt += `\n\nThe ${item.condition.scope ?? 'system'} service ${item.condition.name} on the Pipal host changed from ${item.serviceState} to ${status}. This change was observed at ${new Date(checkedAt).toISOString()}.`;
                  }
                }
                if (shouldRun) {
                  try {
                    submissionId = await admit(tx, { id: item.id, name: item.name, prompt }, scheduledAt);
                    lastRun = { scheduledAt, submissionId };
                  } catch (error) {
                    // Keep an observed change while waiting for admission, without advancing its baseline.
                    if (error instanceof AdmissionBusy) {
                      const checkpoint = { phase: 'dispatch', ...(item.condition && check && { check }) } as const;
                      return error.runTask === undefined ? { ...retry, checkpoint }
                        : { status: 'waiting', on: [error.runTask], policy: 'any', checkpoint } as const;
                    }
                    if (!(error instanceof RuntimeError)) throw error;
                    lastRun = { scheduledAt, error: error.message };
                  }
                }
                const observed = item.lastCheck?.status;
                if (item.condition && observed && observed !== 'unavailable') item.serviceState = observed;
                item.nextRunAt = nextRunAt;
                if (nextRunAt === null) { item.state = 'finished'; revise(item); }
              } else {
                lastRun = { scheduledAt: due, error: failure instanceof RuntimeError ? failure.message : 'Pipal could not send this prompt.' };
                // Skip to the next occurrence. A schedule whose times cannot be calculated pauses.
                let next: number | null = null;
                if (item.schedule.kind === 'cron') try { next = nextOccurrence(item.schedule, now); } catch { /* Paused below. */ }
                item.nextRunAt = next;
                if (next === null) { item.state = item.schedule.kind === 'once' ? 'finished' : 'paused'; revise(item); }
              }
              if (lastRun) item.lastRun = lastRun;
              if (options.notifier && lastRun) {
                // A fresh admission sets live.run here. Reusing a settled receipt after a clock change starts no run.
                const run = submissionId && (await tx.doc(LiveDoc, conv.id)).run;
                const occurrence = run && submissionId && run.inputs.includes(submissionId) ? { run: run.taskId, submission: submissionId }
                  : lastRun.error ? { error: lastRun.error } : undefined;
                if (occurrence) {
                  await tx.createTask(Notify, {
                    destination: options.notifier.destination, name: item.name, timezone: item.schedule.timezone,
                    scheduledAt: lastRun.scheduledAt, dispatchedAt: now, ...occurrence
                  }, { conversationId: conv.id, ownership: { kind: 'conversation' }, background: true });
                }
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
        });
      }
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
  async function changeIn(tx: Tx, id: ConversationId, apply: Change) {
    const state = await tx.doc(Routines, id);
    const item = apply(state, (await tx.doc(Chat, id)).archived);
    const result = item && await present(tx, item, await waitingInputs(tx, id));
    await rearm(tx, id, state);
    return result;
  }
  async function change(chat: string, apply: Change) {
    const conv = await options.writable(chat);
    return conv.commit(tx => changeIn(tx, conv.id, apply), context);
  }
  function checkActive(archived: boolean) {
    if (archived) throw new RuntimeError(409, 'Restore this chat before scheduling a prompt.');
  }
  function createChange(input: RoutineInput, id: string = randomUUID()): Change {
    const definition = validate(input);
    const key = id.toLowerCase();
    return (state, archived) => {
      const existing = state.items.find(item => item.id === key);
      if (existing) {
        if (existing.name === definition.name && existing.prompt === definition.prompt && sameSchedule(existing.schedule, definition.schedule)
            && sameRoutineCondition(existing.condition, definition.condition)) return existing;
        throw new RuntimeError(409, 'This routine ID is already in use.');
      }
      if (definition.condition && !options.checkService) throw new RuntimeError(400, 'Local service checks are unavailable on this host.');
      checkActive(archived);
      if (state.items.length >= routineLimit) throw new RuntimeError(409, `A chat can have ${routineLimit} routines. Delete one to add another.`);
      const item: StoredRoutine = {
        ...definition, id: key, revision: 1, state: 'active', nextRunAt: nextOccurrence(definition.schedule, Date.now()), lastRun: null
      };
      state.items.push(item);
      return item;
    };
  }
  function editChange(id: string, input: RoutineInput, revision?: number): Change {
    const definition = validate(input);
    return (state, archived) => {
      const item = find(state, id);
      if (revision !== undefined && revision !== (item.revision ?? 1)) {
        throw new RuntimeError(409, 'This routine changed since you opened it. Reload it and try again.', 'routine_revision_conflict');
      }
      if (!sameSchedule(item.schedule, definition.schedule)) {
        const at = nextOccurrence(definition.schedule, Date.now());
        if (item.state !== 'paused') { checkActive(archived); item.state = 'active'; item.nextRunAt = at; }
      }
      if (!sameRoutineCondition(item.condition, definition.condition)) {
        if (definition.condition && !options.checkService) throw new RuntimeError(400, 'Local service checks are unavailable on this host.');
        delete item.serviceState;
        delete item.lastCheck;
        if (!definition.condition) delete item.condition;
      }
      Object.assign(item, definition);
      revise(item);
      return item;
    };
  }
  function pauseChange(id: string, paused: boolean): Change {
    return (state, archived) => {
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
    };
  }
  function removeChange(id: string): Change {
    return state => {
      const { id: removed } = find(state, id);
      state.items = state.items.filter(item => item.id !== removed);
      return undefined;
    };
  }
  async function authorize(tx: Tx, id: ConversationId) {
    if (options.enabled === false) throw new Error('Routine tools are disabled.');
    const conversation = await tx.conversation(id);
    if (!conversation) throw new RuntimeError(404, 'Conversation not found.');
    if (conversation.owner) throw new RuntimeError(409, 'Use the parent conversation to manage routines.');
  }
  async function mutate(api: ToolExecutionApi, ctx: Context, apply: Change, removed?: string) {
    return api.commit(async tx => {
      await authorize(tx, api.conversationId);
      const receipt = await tx.doc(ToolResult, api.taskId);
      if (receipt.text !== undefined) return output(receipt.text);
      const result = await changeIn(tx, api.conversationId, apply);
      receipt.text = JSON.stringify(result ?? { ok: true, id: removed });
      return output(receipt.text);
    }, ctx);
  }
  const extension = defineExtension({ name: 'pipal.routines', tasks: [Alarm, Notify], tools: [
    defineTool({ name: 'create_routine', replay: 'safe', callers: ['model'],
      description: 'Schedule a prompt to run in this chat, even with the browser closed. A recurring routine can check a named local service and run the prompt on a change of state. It runs with this chat’s current model, tools, and approval settings. Returns the saved routine and its next run or check time in Unix milliseconds. Only report success after this tool succeeds.',
      parameters: obj(definitionFields), execute: (input, api, ctx) => mutate(api, ctx, createChange(input)) }),
    defineTool({ name: 'list_routines', replay: 'safe', callers: ['model'],
      description: 'List this chat’s routines, including IDs, revisions, schedules, states, nextRunAt in Unix milliseconds, and last run results. Read before changing an existing routine.',
      parameters: obj({}), async execute(_input, api, ctx) {
        const state = await api.snapshot(Routines, api.conversationId, ctx);
        return api.commit(async tx => {
          await authorize(tx, api.conversationId);
          if (!state?.items.length) return output('[]');
          const waiting = await waitingInputs(tx, api.conversationId);
          return output(JSON.stringify(await Promise.all(state.items.map(item => present(tx, item, waiting)))));
        }, ctx);
      } }),
    defineTool({ name: 'update_routine', replay: 'safe', callers: ['model'],
      description: 'Replace a routine’s name, prompt, schedule, and optional condition in this chat. Include its existing condition to keep checking that service. Supply its current revision from list_routines. A paused routine stays paused. Return the saved routine before confirming the change.',
      parameters: obj({ id: handle, revision: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), ...definitionFields }),
      execute: ({ id, revision, ...input }, api, ctx) => mutate(api, ctx, editChange(id, input, revision)) }),
    defineTool({ name: 'pause_routine', replay: 'safe', callers: ['model'],
      description: 'Pause a routine in this chat with paused=true, or resume it with paused=false. Resuming schedules its next future occurrence. A finished one-off must be updated with a future time instead.',
      parameters: obj({ id: handle, paused: bool() }), execute: ({ id, paused }, api, ctx) => mutate(api, ctx, pauseChange(id, paused)) }),
    defineTool({ name: 'delete_routine', replay: 'safe', callers: ['model'],
      description: 'Delete a routine from this chat when the user asks to remove it. This stops future occurrences; an already running occurrence is unaffected.',
      parameters: obj({ id: handle }), execute: ({ id }, api, ctx) => mutate(api, ctx, removeChange(id), id) })
  ] });
  return {
    extension,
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
      return (await change(chat, createChange(input, id)))!;
    },
    /** Replace a routine's definition. With `revision`, only the routine at that revision: an editor's copy that is not current is refused. */
    async edit(chat: string, id: string, input: RoutineInput, revision?: number) {
      return (await change(chat, editChange(id, input, revision)))!;
    },
    async setPaused(chat: string, id: string, paused: boolean) {
      return (await change(chat, pauseChange(id, paused)))!;
    },
    async remove(chat: string, id: string) {
      await change(chat, removeChange(id));
    }
  };
}
