/// <reference lib="esnext.temporal" />
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BACKGROUND_CONTEXT as context, type Context } from '@earendil-works/chord/context';
import {
  AgentDoc, LiveDoc, defineDoc, defineExtension, defineSignal, defineTask, defineTool, type Conversation, type ConversationHandle, type ConversationId, type Harness, type SubmissionId,
  type TaskId, type TaskInspection, type ToolExecutionApi, type Tx
} from '@earendil-works/pi-durable';
import { bool, lit, num, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import {
  workspaceName, messageLimit, requiresInteractiveSession, sameRoutineCondition, sameSchedule, serviceNamePattern, timeLimitError,
  type Routine, type RoutineCheck, type RoutineCondition, type RoutineGroup, type RoutineInput, type RoutineRun
} from './contracts.ts';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { readAssistant } from './message-delivery.ts';
import { modelFailure } from './model-failure.ts';
import { dueOccurrence, nextOccurrence } from './routine-schedule.ts';
import { routineDeadline, routineNotificationTask, type RoutineNotifier } from './routine-notifications.ts';
import { Chat, checkWorkspaceRevision, requireToolChat, revealControls, selectedModel, workspacePin, type WorkspacePin } from './chat.ts';
import { topLevelPages } from './view.ts';
import { waitingForUser } from './workspace-approval.ts';

type StoredRoutine = Omit<Routine, 'lastRun'> & {
  workspace?: WorkspacePin;
  serviceState?: Exclude<RoutineCheck['status'], 'unavailable'>;
  lastRun: { scheduledAt: number; submissionId?: SubmissionId; error?: string } | null;
};
type RoutineState = { items: StoredRoutine[]; alarm?: { id: TaskId; at: number } };
type Occurrence = { routineId: string; revision: number; dueAt: number };
type ObservedCheck = Occurrence & { observation: RoutineCheck };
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
const timezone = str({ minLength: 1, maxLength: 128 });
const definitionFields = {
  name: str({ minLength: 1, maxLength: 160 }),
  prompt: str({ minLength: 1, maxLength: messageLimit }),
  schedule: union([
    obj({ kind: lit('once'), localTime: str({ minLength: 1, maxLength: 32 }), timezone }),
    obj({ kind: lit('cron'), expression: str({ minLength: 1, maxLength: 128 }), timezone })
  ])
};
const serviceCondition = obj({
  kind: lit('service'), name: str({ pattern: serviceNamePattern.source }), scope: opt(oneOf(['system', 'user']))
});
const reference = { id: str({ format: 'uuid' }), revision: num({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 }) };
const patchFields = { ...reference, name: opt(definitionFields.name), prompt: opt(definitionFields.prompt), schedule: opt(definitionFields.schedule) };
const withCondition = obj({ ...patchFields, condition: opt(union([serviceCondition, lit(false)])) });
type Change = (state: RoutineState, archived: boolean, workspace: WorkspacePin, fromTool: boolean) => StoredRoutine | undefined;
const output = (text: string) => ({ output: [{ type: 'text' as const, text }] });

// Tool results must stay valid JSON under Pi's 50 KiB limit, even with escaped Unicode.
function toolRoutine({ prompt, ...routine }: Routine) {
  const nextRunLocal = routine.nextRunAt === null ? null
    : Temporal.Instant.fromEpochMilliseconds(routine.nextRunAt).toZonedDateTimeISO(routine.schedule.timezone).toString();
  const text = prompt.length <= 256 ? { prompt } : { promptPreview: prompt.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '') };
  return { ...routine, ...text, nextRunLocal };
}

function earliest(state: RoutineState) {
  let first: StoredRoutine | undefined;
  for (const item of state.items) {
    if (item.nextRunAt !== null && item.nextRunAt < (first?.nextRunAt ?? Infinity)) first = item;
  }
  return first;
}
function matchesOccurrence(item: StoredRoutine, occurrence?: Occurrence) {
  return occurrence?.routineId === item.id && occurrence.revision === item.revision && occurrence.dueAt === item.nextRunAt;
}
function find(state: RoutineState, id: string, revision?: number) {
  // UUIDs compare without regard to case.
  const key = id.toLowerCase();
  const item = state.items.find(item => item.id === key);
  if (!item) throw new RuntimeError(404, 'Routine not found in this chat.');
  if (revision !== undefined && revision !== item.revision) {
    throw new RuntimeError(409, 'This routine changed since you opened it. Reload it and try again.', 'routine_revision_conflict');
  }
  return item;
}
/** A change of a routine's definition or state, which an editor that loaded an earlier revision must not overwrite. */
function revise(item: StoredRoutine) {
  item.revision++;
}
function pause(item: StoredRoutine) {
  if (item.state !== 'active') return;
  item.state = 'paused';
  item.nextRunAt = null;
  revise(item);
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
type CompletedRuns = Map<SubmissionId, RoutineRun>;
async function present(tx: Tx, id: ConversationId, item: StoredRoutine, completed?: CompletedRuns): Promise<Routine> {
  const last = item.lastRun;
  let lastRun = last?.submissionId !== undefined ? completed?.get(last.submissionId) : undefined;
  if (last && !lastRun) {
    const receipt = last.submissionId === undefined ? undefined : await tx.submission(last.submissionId);
    let reason = receipt?.status === 'unanswered' ? receipt.reason : last.error;
    let status: RoutineRun['status'];
    if (!receipt) status = 'failed';
    else if (receipt.status === 'done') {
      reason = receipt.answer && (await readAssistant(tx, receipt.answer)).cutoff;
      status = reason ? 'failed' : 'completed';
    } else if (receipt.status === 'unanswered') {
      if (reason === 'aborted' && (await routineDeadline(tx, id, receipt.id)).expired) reason = timeLimitError;
      status = reason === 'aborted' ? 'stopped' : 'failed';
    } else {
      // A chat admits one input at a time. Only its unsettled receipt needs a live approval check.
      const { run, tools } = await tx.doc(LiveDoc, id);
      status = run?.inputs.includes(receipt.id) && await waitingForUser(tx, id, tools) ? 'waiting' : 'running';
    }
    const entry = receipt?.answer ?? receipt?.entry;
    const failure = receipt?.status === 'unanswered' && receipt.reason === 'model_error' && modelFailure(receipt.detail).reason;
    lastRun = {
      scheduledAt: last.scheduledAt, status, ...(reason && { reason }), ...(entry && { messageId: entry + '.0' }),
      ...(failure && { failureReason: failure })
    };
    // Terminal receipts and answers are immutable. Keep only the status summary for repeated polls.
    if (completed && receipt?.status === 'done') {
      if (completed.size >= 512) completed.clear();
      completed.set(receipt.id, lastRun);
    }
  }
  const { serviceState: _baseline, workspace, ...definition } = item;
  return { ...definition, schedule: { ...item.schedule }, lastRun: lastRun ? { ...lastRun } : null,
    ...(workspace?.location && { workspaceName: workspaceName(workspace.location, workspace.project) }),
    ...(item.condition && { condition: { ...item.condition } }), ...(item.lastCheck && { lastCheck: { ...item.lastCheck } }) };
}

/** Whether a chat has a routines document. Reading one never creates it, while `tx.doc()` does. */
export async function hasRoutines(harness: Harness, id: ConversationId) {
  return (await harness.snapshot(Routines, id, context)) !== undefined;
}
export function routineReader(harness: Harness) {
  const completed: CompletedRuns = new Map();
  async function list(id: ConversationId) {
    // A snapshot leaves chats without a routines document untouched.
    const state = await harness.snapshot(Routines, id, context);
    if (!state?.items.length) return [];
    return harness.commit(tx => Promise.all(state.items.map(item => present(tx, id, item, completed))), context);
  }
  async function listAll(signal?: AbortSignal) {
    const groups: RoutineGroup[] = [];
    for await (const page of topLevelPages(harness, signal)) {
      for (const { id } of page) {
        const routines = await list(id);
        const meta = routines.length ? await harness.snapshot(Chat, id, context) : undefined;
        if (meta) groups.push({ conversationId: String(id), title: meta.title, archived: meta.archived, routines });
      }
    }
    return groups;
  }
  return { list, listAll };
}

export type AdmitRoutine = (tx: Tx, item: Pick<StoredRoutine, 'id' | 'name' | 'prompt' | 'workspace'>, scheduledAt: number) => Promise<SubmissionId>;
export function createRoutines(options: {
  enabled?: boolean;
  notifier?: RoutineNotifier;
  checkService?: RoutineServiceCheck;
  writable: (id: string) => Promise<Conversation>;
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  prepare: (conv: ConversationHandle) => AdmitRoutine | null;
}) {
  const Notify = routineNotificationTask(options.notifier);
  // One background alarm per chat. Editing or pausing wakes the superseded alarm, even if the
  // host dies during the change. An already-woken invocation checks its identity in the dispatch commit.
  const Alarm = defineTask<{ at: number; checkpoint?: AlarmCheckpoint }, AlarmCheckpoint, null>({
    name: 'pipal.routine-alarm', version: 1, initial: input => input.checkpoint ?? { phase: 'wait' },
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
            && candidate.nextRunAt <= runtime.now() && !matchesOccurrence(candidate, check)) {
          let status: RoutineCheck['status'] = 'unavailable';
          try { status = await options.checkService?.(candidate.condition, runtime.signal) ?? 'unavailable'; }
          catch { /* Record an unavailable observation unless the task was cancelled. */ }
          runtime.signal.throwIfAborted();
          check = { routineId: candidate.id, revision: candidate.revision, dueAt: candidate.nextRunAt,
            observation: { status, checkedAt: runtime.now() } };
        }
        await options.exclusive(async () => {
          // Only a top-level chat has routines, and it keeps its ownership.
          const conv = (await runtime.conversation(task.conversationId, ctx))!;
          const admit = options.prepare(conv);
          let attempted: Occurrence | undefined;
          const attempt = (failure?: unknown) => runtime.commit(async tx => {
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
                attempted = { routineId: item.id, revision: item.revision, dueAt: due };
                const { scheduledAt, nextRunAt } = dueOccurrence(item.schedule, due, now);
                let prompt = item.prompt;
                let shouldRun = true;
                if (item.condition) {
                  // An edit can leave the alarm time unchanged while replacing the condition or due routine.
                  if (!check || !matchesOccurrence(item, check)) return retry;
                  item.lastCheck = check.observation;
                  const { status, checkedAt } = check.observation;
                  shouldRun = status !== 'unavailable' && item.serviceState !== undefined && item.serviceState !== status;
                  if (shouldRun) {
                    prompt += `\n\nThe ${item.condition.scope ?? 'system'} service ${item.condition.name} on the Pipal host changed from ${item.serviceState} to ${status}. This change was observed at ${new Date(checkedAt).toISOString()}.`;
                  }
                }
                if (shouldRun) {
                  try {
                    const submissionId = await admit(tx, { id: item.id, name: item.name, prompt, workspace: item.workspace }, scheduledAt);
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
              } else if (matchesOccurrence(item, attempted)) {
                // Recover from the saved due time too. Starting fresh at 'now' can repeat a run when clocks go back.
                let occurrence;
                try { occurrence = dueOccurrence(item.schedule, due, now); } catch { /* Pause a broken calendar below. */ }
                lastRun = { scheduledAt: occurrence?.scheduledAt ?? due,
                  error: failure instanceof RuntimeError ? failure.message : 'Pipal could not send this prompt.' };
                item.nextRunAt = occurrence?.nextRunAt ?? null;
                if (item.nextRunAt === null) { item.state = item.schedule.kind === 'once' ? 'finished' : 'paused'; revise(item); }
              }
              if (lastRun) item.lastRun = lastRun;
              if (options.notifier && lastRun) {
                // A fresh admission sets live.run here. Reusing a settled receipt after a clock change starts no run.
                const { submissionId } = lastRun;
                const run = submissionId && (await tx.doc(LiveDoc, conv.id)).run;
                const occurrence = run && submissionId
                  ? { submission: submissionId, ...(run.inputs.includes(submissionId) && { run: run.taskId }) }
                  : lastRun.error ? { error: lastRun.error } : undefined;
                if (occurrence) {
                  await Notify.enqueue(tx, conv.id, {
                    destination: options.notifier.destination, name: item.name, timezone: item.schedule.timezone,
                    scheduledAt: lastRun.scheduledAt, dispatchedAt: now, ...occurrence
                  });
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
            // An edit or pause can keep the alarm ID. Fail only the attempted occurrence and rearm any replacement.
            runtime.report(error);
            await attempt(error);
          }
        });
      }
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
  });

  function arm(tx: Tx, conversationId: ConversationId, at: number, checkpoint?: AlarmCheckpoint) {
    return tx.createTask(Alarm, { at, ...(checkpoint && { checkpoint }) }, { conversationId, ownership: { kind: 'conversation' }, background: true });
  }
  async function rearm(tx: Tx, conversationId: ConversationId, state: RoutineState) {
    // A faulted alarm never wakes. Replace it, even when the time is unchanged.
    if (state.alarm && (await tx.task(state.alarm.id))?.state.status === 'terminal') delete state.alarm;
    const at = earliest(state)?.nextRunAt ?? undefined;
    if (at === state.alarm?.at) return;
    if (state.alarm) await tx.signal(state.alarm.id, Changed, 'changed', {});
    if (at === undefined) delete state.alarm;
    else state.alarm = { id: await arm(tx, conversationId, at), at };
  }
  async function changeIn(tx: Tx, id: ConversationId, apply: Change, fromTool = false, expectedModel?: string) {
    const state = await tx.doc(Routines, id);
    const chat = await tx.doc(Chat, id);
    const count = state.items.length;
    const item = apply(state, chat.archived, fromTool && chat.routineWorkspace ? chat.routineWorkspace : chat, fromTool);
    // A replay returns the original routine even after a model or workspace change.
    if (item?.state === 'active') {
      const agent = await tx.doc(AgentDoc, id);
      if (state.items.length > count) selectedModel(agent, expectedModel);
      if (requiresInteractiveSession(agent.model?.provider)) throw new RuntimeError(409, 'Choose another model to schedule prompts.');
      if (!count) revealControls(agent, controls);
    }
    const result = item && await present(tx, id, item);
    await rearm(tx, id, state);
    return result;
  }
  async function change(chat: string, apply: Change, expectedModel?: string) {
    const conv = await options.writable(chat);
    return conv.commit(tx => changeIn(tx, conv.id, apply, false, expectedModel), context);
  }
  function checkActive(archived: boolean) {
    if (archived) throw new RuntimeError(409, 'Restore this chat before scheduling a prompt.');
  }
  function createChange(input: RoutineInput, id: string = randomUUID(), workspaceRevision?: number): Change {
    const definition = validate(input);
    const key = id.toLowerCase();
    const sameDefinition = (item: StoredRoutine) => item.name === definition.name && item.prompt === definition.prompt
      && sameSchedule(item.schedule, definition.schedule) && sameRoutineCondition(item.condition, definition.condition);
    return (state, archived, workspace, fromTool) => {
      const existing = state.items.find(item => item.id === key);
      if (existing) {
        if (sameDefinition(existing)) return existing;
        throw new RuntimeError(409, 'This routine ID is already in use.');
      }
      checkWorkspaceRevision(workspace, workspaceRevision);
      if (definition.condition && !options.checkService) throw new RuntimeError(400, 'Local service checks are unavailable on this host.');
      checkActive(archived);
      const pin = workspace.location ? workspacePin(workspace) : undefined;
      if (fromTool) {
        const match = state.items.find(item => item.state === 'active' && sameDefinition(item) && isDeepStrictEqual(item.workspace, pin));
        if (match) return match;
      }
      if (state.items.length >= routineLimit) throw new RuntimeError(409, `A chat can have ${routineLimit} routines. Delete one to add another.`);
      const item: StoredRoutine = {
        ...(pin && { workspace: pin }),
        ...definition, id: key, revision: 1, state: 'active', nextRunAt: nextOccurrence(definition.schedule, Date.now()), lastRun: null
      };
      state.items.push(item);
      return item;
    };
  }
  function editChange(id: string, revision: number | undefined, update: (current: RoutineInput) => RoutineInput): Change {
    return (state, archived) => {
      const item = find(state, id, revision);
      const definition = validate(update(item));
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
  function pauseChange(id: string, paused: boolean, revision?: number): Change {
    return (state, archived) => {
      const item = find(state, id, revision);
      if (paused) pause(item);
      else if (item.state === 'paused') {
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
  function removeChange(id: string, revision?: number): Change {
    return state => {
      const { id: removed } = find(state, id, revision);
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
    await requireToolChat(api, ctx);
    return api.commit(async tx => {
      await authorize(tx, api.conversationId);
      const receipt = await tx.doc(ToolResult, api.taskId);
      if (receipt.text !== undefined) return output(receipt.text);
      const result = await changeIn(tx, api.conversationId, apply, true);
      receipt.text = JSON.stringify(result ? toolRoutine(result) : { ok: true, id: removed });
      return output(receipt.text);
    }, ctx);
  }
  const updateParameters: typeof withCondition = options.checkService ? withCondition : obj(patchFields);
  const extension = defineExtension({ name: 'pipal.routines', tasks: [Alarm, Notify.task], tools: [
    defineTool({ name: 'create_routine', replay: 'safe', callers: ['model'],
      // Update always has create alongside it. Describe the shared formats once and validate both calls in full.
      description: 'Schedule a self-contained prompt in this chat even with the browser closed. Runs with the current model in the workspace selected now. Switching workspaces resets automatic approvals. Reuses an identical active routine in this workspace revision. Confirm only on success using nextRunLocal.'
        + ' Use an IANA timezone (e.g. Asia/Kolkata). For once, set a future unambiguous localTime (YYYY-MM-DDTHH:mm, no offset). For cron, use five numeric fields (minute hour day-of-month month day-of-week, e.g. 0 7 * * * for 7 AM daily).'
        + (options.checkService ? ' Service conditions require cron. Watch a host systemd service or launchd label (default scope system). Run on active/inactive changes after the first stable check.' : ''),
      parameters: options.checkService ? obj({ ...definitionFields, condition: opt(serviceCondition) }) : obj(definitionFields),
      execute: (input, api, ctx) => mutate(api, ctx, createChange(input)) }),
    defineTool({ name: 'list_routines', replay: 'safe', callers: ['model'],
      description: 'List routines in this chat. For a full prompt pass readPrompt with id and revision. Pass next back as arguments to continue either result.',
      parameters: obj({ after: opt(reference.id), readPrompt: opt(obj({
        ...reference, offset: opt(num({ minimum: 0, maximum: messageLimit, multipleOf: 1 }))
      })) }),
      async execute({ readPrompt, after }, api, ctx) {
        const state = await api.snapshot(Routines, api.conversationId, ctx) ?? { items: [] };
        return api.commit(async tx => {
          await authorize(tx, api.conversationId);
          if (readPrompt) {
            const { id, revision, offset = 0 } = readPrompt;
            const { prompt } = find(state, id, revision);
            const remaining = offset ? Array.from(prompt).slice(offset) : undefined;
            const full = JSON.stringify({ text: remaining?.join('') ?? prompt });
            if (Buffer.byteLength(full) <= 50 * 1024) return output(full);
            // Each code point takes at most six JSON bytes, leaving 2 KiB for the cursor.
            const text = (remaining ?? Array.from(prompt)).slice(0, 8192).join('');
            const next = { readPrompt: { id, revision, offset: offset + 8192 } };
            return output(JSON.stringify({ text, next }));
          }
          const { items } = state;
          const start = after ? items.indexOf(find(state, after)) + 1 : 0;
          const end = start + 8;
          const page = await Promise.all(items.slice(start, end).map(item => present(tx, api.conversationId, item)));
          const next = end < items.length ? { after: items[end - 1].id } : undefined;
          return output(JSON.stringify({ routines: page.map(toolRoutine), next }));
        }, ctx);
      } }),
    defineTool({ name: 'update_routine', replay: 'safe', callers: ['model'],
      description: 'Use id and revision from list_routines. Send only changes in create_routine format. Never copy promptPreview into prompt. Paused stays paused.'
        + (options.checkService ? ' Set condition to false to remove the service check.' : ''),
      parameters: updateParameters,
      execute: ({ id, revision, condition, ...changes }, api, ctx) => mutate(api, ctx, editChange(id, revision, current => {
        if (condition === undefined && !Object.keys(changes).length) throw new RuntimeError(400, 'Specify a routine change.');
        return { ...current, ...changes, condition: condition === false ? undefined : condition ?? current.condition };
      })) }),
    defineTool({ name: 'pause_routine', replay: 'safe', callers: ['model'],
      description: 'Set true to pause or false to resume at the next occurrence. Reschedule expired one-offs with update_routine.',
      parameters: obj({ ...reference, paused: bool() }),
      execute: ({ id, revision, paused }, api, ctx) => mutate(api, ctx, pauseChange(id, paused, revision)) }),
    defineTool({ name: 'delete_routine', replay: 'safe', callers: ['model'],
      description: 'Delete on user request. Stops future runs only.',
      parameters: obj(reference), execute: ({ id, revision }, api, ctx) => mutate(api, ctx, removeChange(id, revision), id) })
  ] });
  const controls = (extension.tools ?? []).filter(tool => tool.name !== 'create_routine' && tool.name !== 'list_routines');
  return {
    extension, controls,
    // At the restart limit Pi faults the task on resume, before either phase can run.
    // Replace only the current alarm and retain any service change waiting for admission.
    async recover(harness: Harness, tasks: readonly TaskInspection[], restartLimit: number) {
      for (const { record } of tasks) {
        if (record.kind !== Alarm.definition.name || record.version !== Alarm.definition.version
            || (record.restarts ?? 0) < restartLimit || record.state.status !== 'pending' || record.abortRequested) continue;
        const checkpoint = record.state.checkpoint as AlarmCheckpoint;
        await harness.commit(async tx => {
          const { alarm } = await tx.doc(Routines, record.conversationId);
          if (alarm?.id === record.id) alarm.id = await arm(tx, record.conversationId, alarm.at, checkpoint);
        }, context);
      }
    },
    async requirePaused(tx: Tx, id: ConversationId) {
      if (earliest(await tx.doc(Routines, id))) throw new RuntimeError(409, 'Pause this chat’s routines before switching to OpenCode Go.');
    },
    /** Pause the routines of an archived chat. Only for a chat with routines (`hasRoutines()`): this creates the document. */
    async archive(tx: Tx, id: ConversationId) {
      const state = await tx.doc(Routines, id);
      for (const item of state.items) pause(item);
      await rearm(tx, id, state);
    },
    async create(chat: string, input: RoutineInput, id?: string, workspaceRevision?: number, expectedModel?: string) {
      return (await change(chat, createChange(input, id, workspaceRevision), expectedModel))!;
    },
    /** Replace a routine's definition. With `revision`, only the routine at that revision: an editor's copy that is not current is refused. */
    async edit(chat: string, id: string, input: RoutineInput, revision?: number) {
      return (await change(chat, editChange(id, revision, () => input)))!;
    },
    async setPaused(chat: string, id: string, paused: boolean, revision?: number) {
      return (await change(chat, pauseChange(id, paused, revision)))!;
    },
    async remove(chat: string, id: string, revision?: number) {
      await change(chat, removeChange(id, revision));
    }
  };
}
