import {
  approvalDetails, approvalKey, approvalPark, awaitingApproval, decisionPark, visibleArguments, WorkspaceDecision
} from './workspace-approval.ts';
import { resolve } from 'node:path';
import { BACKGROUND_CONTEXT as context, createContextKey, withAbortSignal, withContextValue, type Context } from '@earendil-works/chord/context';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { measureContext } from './context-window.ts';
import {
  AgentDoc, Harness, LiveDoc, configure, createRegistry, defineDocFamily,
  type HarnessInspection, type InputSubmissionDraft, type AgentChange, type AgentState, type Conversation, type ConversationView, type ConversationId,
  type Cursor, type DocumentWatch, type EntryId, type EntryRecord, type Extension, type LiveState, type SubmissionId, type TaskId, type ToolSlot, type Tx,
  type ToolExecutionApi, type WatchCall
} from '@earendil-works/pi-durable';
import { createHostedSearchExtension } from './hosted-search.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { createTurnContext } from './turn-budget.ts';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type {
  AttachmentInfo, ChatMessage, ConversationInput, ConversationPatch, ConversationSnapshot, ConversationSummary, AgentConfig, TextFile, ThinkingLevel,
  WorkspaceApprovalRequest, WorkspaceChoice, WorkspaceLocation, WorkspacePreferences, WorkspaceSettings
} from './contracts.ts';
import { defaultDevelopmentProject, developmentProjectName, formatMessageText, messageLimit, searchQueryLimit, workspaceLocationLabels, workspaceLocations } from './contracts.ts';
import { createWorkers } from './workers.ts';
import { modelRegistry, type ModelRegistryOptions } from './models.ts';
import {
  Chat, RoutineMessage, ResumeMessage, AttachmentMessage, delegatedConversation, messages, resumableTask, snapshot, summary, topLevelConversations, type Metadata,
  type SpecialistRequests
} from './view.ts';
import { acquireStoreLock } from './store-lock.ts';
import { readSessionInfo } from './session-info.ts';
import { createTranscriptIndex } from './transcript-search.ts';
import { findArtifact } from './web-artifacts.ts';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { taskFaultEvent } from './fault-log.ts';
import { createRoutines, hasRoutines, listRoutines, listWorkspaceRoutines, type RoutineServiceCheck } from './routines.ts';
import { RoutineDeadline, type RoutineNotifier } from './routine-notifications.ts';
import { createDirectMessages, type DirectMessenger } from './direct-messages.ts';
import { wallClockTimer } from './routine-schedule.ts';

export { RuntimeError } from './errors.ts';
export { NoEligibleModels } from './models.ts';
export { nextOccurrence } from './routine-schedule.ts';
export type * from './contracts.ts';
export type { RoutineNotification, RoutineNotifier } from './routine-notifications.ts';
export type { DirectMessenger } from './direct-messages.ts';

export type PreparedAttachment = AttachmentInfo & { parts: (TextContent | ImageContent)[] };
export type AttachmentBatch = {
  ids: readonly string[];
  prepare(supportsImages: boolean): Promise<readonly PreparedAttachment[]>;
};

// Pi loads model content, including image bytes, for every entry in a transcript window.
const transcriptPageSize = 24;
// One indexed receipt per keyed creation, written in the same commit as the chat.
const ChatCreation = defineDocFamily<{ id?: ConversationId; input?: string; location?: WorkspaceChoice; defaultYolo?: true }, null>({
  kind: 'pipal.chat-creation', scope: 'session', family: true, version: 1,
  initial: () => ({}), checkpointWhen: () => true
});
const defaultAgent: AgentConfig = { instructions: 'You are a helpful general-purpose assistant.' };
export interface WorkspaceBinding {
  scope: string;
  projects?: readonly { id: string; directory: string; scope: string }[];
  openProject?(name: string): Promise<void>;
  toolNames?: readonly string[];
}
export interface WorkspaceLocations {
  settings(): WorkspaceSettings;
  save(input: WorkspacePreferences): Promise<WorkspaceSettings>;
  binding(id: WorkspaceLocation): WorkspaceBinding | undefined;
  /** Report binding changes discovered outside a settings save, such as a lost connection. */
  subscribe?(notify: () => void): () => void;
}
export interface RuntimeOptions extends ModelRegistryOptions {
  agent?: AgentConfig;
  extensions?: readonly Extension[];
  delegationEnabled?: boolean;
  routinesEnabled?: boolean;
  routineNotifier?: RoutineNotifier;
  routineServiceCheck?: RoutineServiceCheck;
  directMessenger?: DirectMessenger;
  workspaceApproval?: WorkspaceBinding & {
    extensions: readonly string[];
    locations?: WorkspaceLocations;
  };
  maxConcurrentRuns?: number;
  workerMaxTurns?: number;
  workerTimeoutMs?: number;
  maxTurns?: number;
  runTimeoutMs?: number;
  /** The clock of run deadlines, in epoch milliseconds, and the timer that checks them. Tests pass a manual one. */
  clock?: { now(): number; setTimer(callback: () => unknown, delayMs: number): () => void };
}
const systemClock: NonNullable<RuntimeOptions['clock']> = {
  now: () => Date.now(),
  setTimer: (callback, delayMs) => wallClockTimer(() => void callback(), delayMs, { background: true })
};

type ToolTime = <T>(limitMs: number, operation: () => Promise<T>) => Promise<T>;
export const developmentProject = createContextKey<string>('pipal.development-project');
export const executionLocation = createContextKey<WorkspaceLocation>('pipal.execution-location');
const workspaceToolTime = createContextKey<ToolTime>('pipal.workspace-tool-time');

/** Run a bounded part of an approved workspace action on its own clock. */
export function withWorkspaceToolTime<T>(ctx: Context, limitMs: number, operation: () => Promise<T>) {
  const run = ctx.value(workspaceToolTime);
  return run ? run(limitMs, operation) : operation();
}

function finishToolTime(meta: Metadata, now: number) {
  if (!meta.toolTime) return;
  const { startedAt, limitMs } = meta.toolTime;
  meta.deadline += Math.min(limitMs, Math.max(0, now - startedAt));
  delete meta.toolTime;
}

function title(value: string) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) throw new RuntimeError(400, 'Use a conversation title of 1 to 160 characters.');
  return trimmed;
}

function validateRequestId(requestId: string | undefined) {
  if (requestId !== undefined && (requestId.includes('\0') || !requestId.isWellFormed())) {
    throw new RuntimeError(400, 'Request IDs must be well-formed Unicode without NUL characters.');
  }
}

function validateTimezone(timezone: string | undefined) {
  if (timezone === undefined) return;
  const zone = timezone.trim();
  try {
    if (!zone || zone.length > 128 || /^[+-]/.test(zone)) throw new RangeError();
    new Temporal.ZonedDateTime(0n, zone);
  } catch { throw new RuntimeError(400, 'Choose an IANA timezone such as Asia/Kolkata or UTC.'); }
  return zone;
}

/** Acquire exclusive ownership before loading host modules or opening any store. */
export async function createRuntime(options: RuntimeOptions,
  initialize?: () => Promise<Pick<RuntimeOptions, 'agent' | 'extensions' | 'workspaceApproval'>>) {
  const release = acquireStoreLock(options.dataDir);
  let providers: ReturnType<typeof modelRegistry> | undefined;
  try {
    const resolved = { ...options, ...await initialize?.() };
    providers = modelRegistry(resolved);
    return await openRuntime(resolved, providers, release);
  } catch (error) {
    try { await providers?.close(); } finally { release(); }
    throw error;
  }
}

async function openRuntime(options: RuntimeOptions, providers: ReturnType<typeof modelRegistry>, release: () => void) {
  const {
    delegationEnabled = true, routinesEnabled = true,
    maxTurns = 20, maxConcurrentRuns = 2, workerMaxTurns = 100, workerTimeoutMs = 1_200_000, runTimeoutMs = 120_000, clock = systemClock
  } = options;
  const extensions = [...options.extensions ?? []];
  // Resolve capabilities once, after host modules have loaded. The readers share a tool name.
  const enabled = [...new Set([
    ...extensions.map(extension => extension.name), ...(options.hostedSearchEnabled ? ['pipal.web-search'] : [])
  ])].filter((name, _, names) => name !== 'pipal.delegate'
    && !(name === 'pipal.project-read' && names.includes('pipal.coding')));
  const agent = options.agent ?? defaultAgent;
  if (options.hostedSearchEnabled) extensions.push(createHostedSearchExtension());
  const workspace = options.workspaceApproval;
  const locations = workspace?.locations;
  function workspaceAvailable() {
    return !!workspace && enabled.some(name => workspace.extensions.includes(name));
  }
  function locationOf(meta: Metadata): WorkspaceChoice | undefined {
    if (!locations) return meta.location;
    return meta.location ?? 'none';
  }
  function at(location?: WorkspaceChoice) {
    if (location === 'none') return;
    if (!locations) return workspace;
    return location ? locations.binding(location) : undefined;
  }
  function pinnedScope(meta: Metadata, _location: WorkspaceChoice | undefined) { return meta.projectScope; }
  function boundWorkspace(meta: Metadata, location = locationOf(meta)) {
    const backend = at(location);
    if (!backend) return;
    if (backend.projects) return backend.projects.some(p => p.id === meta.project && p.scope === meta.projectScope) ? backend : undefined;
    if (meta.project) return;
    const scope = pinnedScope(meta, location);
    if (scope !== undefined) return scope === backend.scope ? backend : undefined;
    return location === 'docker' ? undefined : backend;
  }
  function projectScope(meta: Metadata, backend = boundWorkspace(meta)) {
    if (backend && workspaceAvailable()) return meta.projectScope ?? backend.scope;
  }
  function workspaceStatus(meta: Metadata) {
    const location = locationOf(meta);
    const backend = boundWorkspace(meta, location);
    return {
      ...(location && { location, ...(location !== 'none' && !backend && { workspaceUnavailable: true as const }) }),
      ...(meta.yoloScope && backend && meta.yoloScope === projectScope(meta, backend) && { yolo: true as const })
    };
  }
  for (const [key, value] of Object.entries({ maxTurns, maxConcurrentRuns, runTimeoutMs, workerMaxTurns, workerTimeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`Invalid runtime limit: ${key}`);
  }

  const registry = createRegistry();
  const turnBudget = createTurnContext(() => harness);
  registry.install(turnBudget);
  async function authorizeDelegate(tx: Tx, parentId: ConversationId) {
    if (!delegationEnabled || (await tx.conversation(parentId))?.owner) throw new Error('This chat cannot delegate tasks.');
  }
  async function prepareChild(tx: Tx, parentId: ConversationId, childId: ConversationId, task: string) {
    const parent = await tx.doc(Chat, parentId);
    const settings = await tx.doc(AgentDoc, parentId);
    const location = locationOf(parent);
    await configure(tx, childId, {
      ...grants(true, boundWorkspace(parent), location, parent.timezone),
      model: settings.model, thinkingLevel: settings.thinkingLevel,
      maxTurns: Math.min(workerMaxTurns, agent.maxTurns ?? workerMaxTurns)
    });
    const child = await tx.doc(Chat, childId);
    child.title = task.trim().slice(0, 160);
    child.createdAt = Date.now();
    if (parent.timezone) child.timezone = parent.timezone;
    if (location) child.location = location;
    if (parent.project) child.project = parent.project;
    const inheritedScope = pinnedScope(parent, location);
    if (inheritedScope) child.projectScope = inheritedScope;
    const scope = projectScope(parent);
    if (scope && parent.yoloScope === scope) child.yoloScope = scope;
  }
  const workers = createWorkers({
    maxWorkers: maxConcurrentRuns, now: clock.now,
    authorize: authorizeDelegate, prepare: prepareChild,
    conversation: id => harness.conversation(id, context),
    arm, async beginBudget(tx, id) {
      const meta = await tx.doc(Chat, id);
      const owner = (await tx.conversation(id))?.owner;
      if (owner) meta.timezone = (await tx.doc(Chat, owner.conversationId)).timezone;
      await configure(tx, id, { ...grants(true, boundWorkspace(meta), locationOf(meta), meta.timezone),
        maxTurns: Math.min(workerMaxTurns, agent.maxTurns ?? workerMaxTurns) });
      meta.deadline = clock.now() + workerTimeoutMs;
      delete meta.timeLimit; delete meta.toolTime; delete meta.closeoutRun;
    },
    finishWait: id => exclusive(async () => {
      const inputs = (await harness.snapshot(LiveDoc, id, context))?.run?.inputs ?? [];
      await checkRunDeadline(id, inputs);
    })
  });
  registry.install(workers.extension);
  const routines = createRoutines({
    enabled: routinesEnabled, notifier: options.routineNotifier, checkService: options.routineServiceCheck,
    conversation: id => harness.conversation(id, context), writable, exclusive, prepare: prepareRoutineAdmission, armDeadline: arm
  });
  registry.install(routines.extension);
  const direct = createDirectMessages(options.directMessenger);
  registry.install(direct.extension);
  // Pi calls execute again on a parked wake or a replay-safe recovery, without
  // rerunning beforeTool. Check the current allowlist at that same execution boundary.
  for (const extension of extensions) {
    if ([routines.extension.name, workers.extension.name, turnBudget.name, direct.extension.name].includes(extension.name)) throw new Error(extension.name + ' is reserved by the runtime.');
    const scope = workspace?.extensions.includes(extension.name) ? workspace.scope : undefined;
    registry.install({
      ...extension,
      tools: extension.tools?.map(tool => ({
        ...tool,
        ...(scope !== undefined && tool.name !== 'read' && { callers: tool.callers?.filter(caller => caller === 'model') ?? ['model'] as const }),
        async execute(args, api, ctx) {
          // Workspace actions that can change state wait for the user. A woken call reads the decision sent
          // under the key it slept on, and its park names the workspace it asked under.
          const wake = api.wake;
          const parked = approvalPark(api.checkpoint);
          let decided: { allow: boolean; scope: string } | undefined;
          if (wake?.reason === 'signal' && wake.signal === WorkspaceDecision.name) {
            const decision = await api.readSignal(WorkspaceDecision, wake.key, ctx);
            // A call parked by an earlier build slept on the bare workspace.
            if (decision?.kind === 'value') decided = { allow: decision.value.allow, scope: parked?.workspaceScope ?? wake.key };
          }
          // The result keeps no copy of the arguments the user reviewed.
          if (decided) await api.details({}, ctx);
          if (decided?.allow === false) throw new Error('The user denied this workspace action.');
          const meta = await api.snapshot(Chat, api.conversationId, ctx);
          await api.commit(async tx => {
            const owner = (await tx.conversation(api.conversationId))?.owner;
            if (owner && (await tx.doc(Chat, owner.conversationId)).delegations?.some(task => task.child === api.conversationId && task.stopping)) {
              throw new Error('This delegated task has been cancelled.');
            }
          }, ctx);
          const location = meta && locationOf(meta);
          const backend = scope !== undefined && meta ? boundWorkspace(meta, location) : undefined;
          const bound = meta && backend && projectScope(meta, backend);
          if (scope !== undefined && !bound) {
            if (location && location !== 'none') throw new Error(workspaceLocationLabels[location] + ' is unavailable for this chat. Check Project workspace in Settings.');
            throw new Error('This chat has no current workspace binding. Start a new chat and select the project.');
          }
          const supported = backend?.toolNames;
          if (supported && !supported.includes(tool.name)) throw new Error('This tool is unavailable in the selected workspace.');
          let autoScope = meta?.yoloScope;
          if (meta && bound) {
            autoScope = await api.commit(async tx => {
              const owner = (await tx.conversation(api.conversationId))?.owner;
              if (!owner) return meta.yoloScope;
              await authorizeDelegate(tx, owner.conversationId);
              const parent = await tx.doc(Chat, owner.conversationId);
              return parent.yoloScope === meta.yoloScope ? meta.yoloScope : undefined;
            }, ctx);
          }
          const readOnly = tool.name === 'read' || (extension.name === 'pipal.bash' && tool.name === 'background_jobs');
          const gate = readOnly ? undefined : bound;
          let toolContext = bound ? withContextValue(developmentProject, bound, ctx) : ctx;
          if (bound && location && location !== 'none') toolContext = withContextValue(executionLocation, location, toolContext);
          // An approval given under a previous workspace never runs here: the call asks again, on a key of its own.
          if (gate !== undefined && autoScope !== gate && decided?.scope !== gate) {
            // The details name the park, so a decision applies only to the request that the user saw.
            const park = { workspaceScope: gate, parks: (parked?.parks ?? 0) + 1 };
            await api.details({ workspaceScope: gate, arguments: JSON.stringify(args, null, 2), requestedAt: clock.now(), park: park.parks }, ctx);
            return { kind: 'sleep', signals: [approvalKey(park)], checkpoint: park };
          }
          return tool.execute(args, api, withContextValue<ToolTime>(workspaceToolTime,
            (limitMs, operation) => runOnToolTime(api, ctx, limitMs, operation), toolContext));
        }
      }))
    });
  }
  function getModel(id: string) {
    const slash = id.indexOf('/');
    const model = slash > 0 ? providers.models.getModel(id.slice(0, slash), id.slice(slash + 1)) : undefined;
    if (!model) throw new RuntimeError(400, 'Select a configured model.');
    return model;
  }
  function modelSettings(modelId: string, requested?: ThinkingLevel | null, fallback?: ThinkingLevel): AgentChange {
    const model = getModel(modelId);
    const levels = getSupportedThinkingLevels(model);
    if (requested != null && !levels.includes(requested)) {
      throw new RuntimeError(400, 'Select a thinking level supported by this model.');
    }
    // Omission preserves a compatible existing setting. Explicit null delegates effort to Pi.
    const thinkingLevel = requested === undefined && fallback && levels.includes(fallback) ? fallback : requested ?? null;
    return { model: { provider: model.provider, modelId: model.id }, thinkingLevel };
  }
  function grants(isChild: boolean, backend?: WorkspaceBinding, location?: WorkspaceChoice, timezone?: string) {
    const selected = extensions.filter(ext => enabled.includes(ext.name)
      && ((!locations && location !== 'none') || backend || !workspace?.extensions.includes(ext.name)));
    let instructions = agent.instructions;
    if (timezone) {
      instructions += '\n\nThe user’s browser timezone is ' + timezone + '. Use this as the default for dates and times without an explicit timezone, including routine schedules such as “every morning at 9 AM”. A timezone explicitly specified by the user takes precedence. Do not ask for a timezone when this default resolves the request. Request timestamps are UTC instants; interpret local dates and times in the chosen timezone.';
    }
    if (!isChild && routinesEnabled) {
      selected.push(routines.extension);
      instructions += '\n\nUse the routine tools to schedule prompts in this chat when the user asks for recurring or future work. Routines run on the Pipal server even while the browser is closed, using this chat’s current model, tools and approval settings. Write a self-contained prompt describing the work to perform on each run. Use the requested timezone as an IANA name (India Standard Time is Asia/Kolkata); ask if the timezone is unclear. Confirm creation only after the tool succeeds, including the schedule, timezone and next run. Use list_routines to inspect existing routines before changing them; update_routine requires the current revision. Routine tools are available independently of the selected workspace.';
      if (options.routineServiceCheck) instructions += '\nFor requests to monitor a service on the Pipal host, use a recurring cron routine with a service condition. Confirm the service, check interval, and next check. Pipal runs the prompt only when it observes a change from the last known state.';
    }
    if (!isChild && delegationEnabled) {
      selected.push(workers.extension);
      instructions += '\n\nDelegate independent, bounded tasks when parallel work helps. Give each child a self-contained assignment, relevant context, and a clear expected result. Continue your own work while children run; use wait_delegate to collect and verify their results. Children share the selected workspace: assign separate files for edits and integrate their work before reporting completion. Cancel tasks you no longer need. Stopping your response does not cancel independent tasks.';
    }
    if (backend && location && location !== 'none' && workspaceAvailable()) {
      instructions += '\n\nThis chat uses ' + workspaceLocationLabels[location] + '. '
        + (location === 'docker' ? 'Bash runs offline in /workspace, backed by a Docker volume.'
          : 'Run commands in the selected persistent project. The account can download dependencies and run detached services.');
    }
    const names = backend?.toolNames;
    const unsupported = names && selected.filter(ext => workspace?.extensions.includes(ext.name))
      .flatMap(ext => (ext.tools ?? []).filter(tool => !names.includes(tool.name)));
    return { instructions, extensions: [...selected, turnBudget], ...(locations && { tools: unsupported?.length ? { remove: unsupported } : null }) };
  }
  function settings(input: ConversationInput, backend?: WorkspaceBinding, location?: WorkspaceChoice): AgentChange {
    const turnLimit = options.maxTurns === undefined && workspaceAvailable() ? 50 : maxTurns;
    return {
      ...modelSettings(input.model ?? agent.model ?? providers.defaultModel(), input.thinkingLevel, agent.thinkingLevel),
      ...grants(false, locations || location === 'none' ? backend : workspace, location),
      maxTurns: Math.min(agent.maxTurns ?? turnLimit, turnLimit)
    };
  }
  function workspaceToolGranted(name: string) {
    return !!workspace && extensions.some(extension => workspace.extensions.includes(extension.name)
      && !!extension.tools?.some(tool => tool.name === name));
  }
  // A call parked under a previous workspace, or for a host that disabled the tool, is stale. It can still
  // be decided: deny ends it, and approve makes it ask again or fail.
  async function approvalRequests(meta: Metadata, slots: readonly ToolSlot[] = []) {
    const requests = new Map<ToolSlot, WorkspaceApprovalRequest>();
    for (const slot of slots) {
      if (slot.status !== 'sleeping' || slot.taskId === undefined) continue;
      const request = approvalDetails(slot.details);
      if (!request) continue;
      let park = request.park;
      if (park === undefined) {
        // Older records name their park only in the key the task sleeps on.
        const task = (await harness.getTask(slot.taskId, context))?.state;
        const key = task?.status === 'sleeping' ? task.signals?.find(item => item.signal === WorkspaceDecision.name)?.key : undefined;
        park = key === undefined ? undefined : decisionPark(key, request.workspaceScope);
        if (park === undefined) continue;
      }
      const current = request.workspaceScope === projectScope(meta) && workspaceToolGranted(slot.name);
      requests.set(slot, { taskId: String(slot.taskId), park, ...visibleArguments(request.arguments), ...(!current && { stale: true as const }) });
    }
    return requests;
  }
  const databasePath = resolve(options.dataDir, 'durable.sqlite');
  settings({ thinkingLevel: agent.thinkingLevel });
  const harness = await Harness.open(await openNodeSqliteStorage(databasePath), {
    models: providers.models, registry, setTimer: wallClockTimer,
    // Pi never runs a faulted task again, such as a routine alarm. Log it and a task's own error report, without user content.
    onReport: report => {
      const event = taskFaultEvent(report);
      if (event) console.error(JSON.stringify(event));
    },
    settings: {
      extensions: [], stream: { timeoutMs: Math.min(runTimeoutMs, 90_000), maxRetries: 0 },
      retry: {
        maxRetries: 2, baseDelayMs: 250, maxAgentDelayMs: 5_000,
        preventsReplay(event) {
          if (event.type === 'done') return false;
          // Pi may already have revised the shared partial by the time we read a queued delta.
          if (event.type === 'text_delta' && event.delta.length > 0) return true;
          if (event.type === 'text_end' && event.content.length > 0) return true;
          // A search may first appear on the terminal error, before Pi's next partial flush.
          const message = event.type === 'error' ? event.error : event.partial;
          const { searches, sources } = readSearchMetadata(message);
          return !!(searches?.length || sources?.length)
            || message.content.some(block => block.type === 'text' && block.text.length > 0);
        }
      },
      restartLimit: 3, toolExecution: 'sequential', contextRetentionMs: 60_000
    }
  }, context);

  async function find(id: string): Promise<Conversation> {
    const numeric = Number(id);
    const conv = /^[1-9]\d*$/.test(id) && Number.isSafeInteger(numeric)
      ? await harness.conversation(numeric as ConversationId, context) : undefined;
    if (!conv || !(await harness.snapshot(Chat, conv.id, context))) throw new RuntimeError(404, 'Conversation not found.');
    return conv;
  }
  async function artifactData(id: string, artifactId: string) {
    const conv = await find(id);
    const entry = await conv.commit(tx => findArtifact(tx, conv.id, artifactId), context);
    return entry?.data;
  }
  async function writable(id: string) {
    const conv = await find(id);
    if (await conv.commit(async tx => (await tx.conversation(conv.id))?.owner, context)) {
      throw new RuntimeError(409, 'Use the parent conversation to manage this delegated task.');
    }
    return conv;
  }

  // A chat also shows the workspace requests that the specialists of its sleeping delegate calls wait on.
  // Specialists cannot delegate, so the requests are one level down.
  function sleepingDelegations(_view: ConversationView, meta: Metadata) {
    return (meta.delegations ?? []).filter(task => task.status === 'running').map(task => task.child);
  }
  async function specialistRequests(children: ConversationId[]) {
    const requests = new Map<ConversationId, { name: string; approval: WorkspaceApprovalRequest }[]>();
    for (const child of children) {
      const [chat, live] = await Promise.all([harness.snapshot(Chat, child, context), harness.snapshot(LiveDoc, child, context)]);
      if (!chat) continue;
      const approvals = await approvalRequests(chat, live?.tools);
      if (approvals.size) requests.set(child, Array.from(approvals, ([{ name }, approval]) => ({ name, approval })));
    }
    return requests;
  }
  // Streaming revisions share immutable entries. Reuse their measurement while only live output changes.
  const measurements = new WeakMap<EntryRecord, Awaited<ReturnType<typeof measureContext>>>();
  async function readSnapshot(conv: Conversation, meta: Metadata, view: ConversationView, requests?: SpecialistRequests, transcript?: ChatMessage[]) {
    const tail = view.entries.at(-1);
    let measured = tail && measurements.get(tail);
    if (tail && !measured) {
      measured = await measureContext(conv, view.entries);
      measurements.set(tail, measured);
    }
    const ref = (view.docs['pi.agent'] as AgentState).model;
    const limit = ref && providers.recordedModel(ref.provider, ref.modelId)?.contextWindow;
    const approvals = await approvalRequests(meta, (view.docs['pi.live'] as LiveState | undefined)?.tools);
    return snapshot(meta, view, {
      used: measured?.used ?? 0, limit: limit && limit > 0 ? limit : null,
      source: ref && measured?.reportedModel === `${ref.provider}/${ref.modelId}` ? 'reported' : 'estimated'
    }, workspaceStatus(meta), approvals, requests ?? await specialistRequests(sleepingDelegations(view, meta)), transcript);
  }
  const locationListeners = new Set<() => void>();
  function notifyLocations() {
    for (const notify of locationListeners) notify();
  }
  async function* watch(id: string, signal: AbortSignal): AsyncGenerator<ConversationSnapshot> {
    const conv = await find(id);
    const ctx = withAbortSignal(signal, context);
    const view = await conv.watch(ctx, { min: transcriptPageSize });
    // The live state of each specialist that a sleeping delegate call runs.
    const specialists = new Map<ConversationId, DocumentWatch<LiveState>>();
    try {
      const meta = await harness.watchDoc(Chat, conv.id, ctx);
      if (!meta) throw new RuntimeError(404, 'Conversation not found.');
      let next = Promise.withResolvers<void>();
      let changedHere = true;
      const notify = () => { changedHere = true; next.resolve(); };
      if (locations) locationListeners.add(notify);
      try {
        // Pi keeps each watch's latest value. Coalesce notifications while the reader is slow.
        // A change of this chat sends a snapshot, and a specialist's change only when its requests change.
        let ended = false;
        const changed = async (call: WatchCall<unknown>) => { if (call.kind === 'value') notify(); };
        view.start(changed);
        meta.start(changed);
        void Promise.race([view.closed, meta.closed]).then(() => { ended = true; next.resolve(); });
        let shown = '';
        let previousEntries: readonly EntryRecord[] | undefined;
        let transcript: ChatMessage[] | undefined;
        while (!ended && !signal.aborted) {
          const send = changedHere;
          changedHere = false;
          const current = view.value;
          const metadata = meta.value;
          const children = sleepingDelegations(current, metadata);
          for (const [child, watch] of specialists) {
            if (!children.includes(child)) { specialists.delete(child); await watch.stop(); }
          }
          for (const child of children) {
            const watch = specialists.has(child) ? undefined : await harness.watchDoc(LiveDoc, child, ctx);
            if (watch) {
              specialists.set(child, watch);
              let tools = watch.value.tools;
              watch.start(async call => {
                if (call.kind === 'value' && (call.retired || call.value.tools !== tools)) {
                  tools = call.value.tools;
                  next.resolve();
                }
              });
            }
          }
          const requests = await specialistRequests(children);
          const key = JSON.stringify([...requests]);
          if (send || key !== shown) {
            shown = key;
            // Read-only consumers can share the projection while Pi changes just the live generation.
            if (previousEntries !== current.entries) {
              previousEntries = current.entries;
              transcript = messages(current.entries);
            }
            yield await readSnapshot(conv, metadata, current, requests, transcript);
          }
          await next.promise;
          next = Promise.withResolvers<void>();
        }
      } finally {
        locationListeners.delete(notify);
        await meta.stop();
      }
    } finally {
      for (const watch of specialists.values()) await watch.stop();
      await view.stop();
    }
  }
  async function currentSnapshot(conv: Conversation) {
    const view = await conv.watch(context, { min: transcriptPageSize });
    try {
      const meta = (await harness.snapshot(Chat, conv.id, context))!;
      return await readSnapshot(conv, meta, view.value);
    } finally { await view.stop(); }
  }

  async function createConversation(input: ConversationInput, requestId?: string) {
    validateRequestId(requestId);
    let location = input.location;
    let checked: WorkspaceBinding | undefined;
    let defaultYolo: boolean | undefined;
    const save = () => harness.commit(async tx => {
      const receipt = requestId ? await tx.doc(ChatCreation, requestId.toLowerCase(), null) : undefined;
      const preferences = locations?.settings();
      defaultYolo ??= receipt?.input === undefined ? preferences?.defaultYolo === true : receipt.defaultYolo === true;
      // With the default on, omission differs from an explicit choice.
      const fields = receipt && { title: input.title, model: input.model,
        thinkingLevel: input.thinkingLevel, yolo: input.yolo ?? (defaultYolo ? null : false), project: input.project };
      const signature = fields && JSON.stringify({ ...fields, location: input.location });
      const reservedLocation = receipt?.location;
      if (receipt?.input !== undefined && receipt.input !== signature) {
        throw new RuntimeError(409, 'Request ID was already used for another conversation.');
      }
      if (receipt?.id !== undefined) return receipt.id;
      const eligible = workspaceAvailable();
      if (preferences) location ??= reservedLocation ?? (eligible ? preferences.defaultLocation ?? 'none' : 'none');
      const backend = eligible ? at(location) : undefined;
      if (location && location !== 'none' && (!locations || !eligible)) throw new RuntimeError(400, 'This chat cannot use the selected workspace.');
      if (locations && location && location !== 'none' && !backend) {
        throw new RuntimeError(409, workspaceLocationLabels[location] + ' is unavailable. Choose an enabled location or check Project workspace in Settings.');
      }
      if (input.yolo && !backend) throw new RuntimeError(400, 'This chat has no available workspace.');
      const projects = backend?.projects;
      const canOpen = projects && backend?.openProject;
      const name = input.project ?? (canOpen ? defaultDevelopmentProject : projects?.[0]?.id);
      const project = projects?.find(p => p.id === name);
      const changes = settings(input, backend, location);
      const chatTitle = title(input.title ?? 'New conversation');
      if (receipt && receipt.input === undefined) {
        receipt.input = signature;
        if (location) receipt.location = location;
        if (defaultYolo) receipt.defaultYolo = true;
      }
      if (name !== undefined && (!project || (locations && canOpen && !checked))) {
        if (!backend || !canOpen) throw new RuntimeError(400, 'Select an available development project.');
        if (!developmentProjectName.test(name)) throw new RuntimeError(400, 'Use a project name of 1 to 64 characters, starting with a letter or number. Spaces, hyphens and underscores are allowed.');
        return { open: name, backend };
      }
      if (checked && backend !== checked) throw new RuntimeError(409, 'The workspace changed while opening the project. Review the selected location and retry.');
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await configure(tx, id, changes);
      const meta = await tx.doc(Chat, id);
      meta.title = chatTitle;
      meta.createdAt = Date.now();
      if (location) meta.location = location;
      if (project) { meta.project = project.id; meta.projectScope = project.scope; }
      else if (location === 'docker' && backend) meta.projectScope = backend.scope;
      if (backend && (input.yolo ?? defaultYolo)) meta.yoloScope = projectScope(meta);
      if (receipt) receipt.id = id;
      return id;
    }, context);
    let saved = await save();
    if (typeof saved === 'object') {
      // Opening a directory can require a network round trip. Keep it outside the store transaction.
      checked = saved.backend;
      await checked.openProject!(saved.open);
      saved = await save();
      if (typeof saved === 'object') throw new RuntimeError(503, 'The development project could not be opened.');
    }
    return (await harness.conversation(saved, context))!;
  }
  async function list() {
    const items: ConversationSummary[] = [];
    for await (const id of topLevelConversations(harness)) {
      const meta = await harness.snapshot(Chat, id, context);
      if (meta) items.push(summary(id, meta, (await harness.snapshot(AgentDoc, id, context))!, workspaceStatus(meta)));
    }
    return items;
  }
  function waitingForApproval() {
    return harness.commit(async tx => {
      const roots = new Set<ConversationId>();
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanTasks({ status: 'sleeping' }, 100, cursor);
        for (const task of page.items) {
          if (task.abortRequested || task.state.status !== 'sleeping' ||
            !task.state.signals?.some(item => item.signal === WorkspaceDecision.name)) continue;
          roots.add((await tx.conversation(task.conversationId))?.owner?.conversationId ?? task.conversationId);
        }
        cursor = page.next;
      } while (cursor);
      const rows: ConversationSummary[] = [];
      for (const id of roots) {
        const meta = await tx.doc(Chat, id);
        rows.push(summary(id, meta, await tx.doc(AgentDoc, id), workspaceStatus(meta)));
      }
      return rows;
    }, context);
  }
  async function patch(id: string, patch: ConversationPatch) {
    const conv = await writable(id);
    // Archiving pauses the chat's routines. A chat without routines keeps no routines document.
    const pause = async (tx: Tx) => { if ((await tx.doc(Chat, conv.id)).archived) await routines.archive(tx, conv.id); };
    const scheduled = patch.archived === true && await hasRoutines(harness, conv.id);
    await conv.commit(async tx => {
      const meta = await tx.doc(Chat, conv.id);
      // Old Docker chats could have recorded their only binding in a YOLO grant.
      // Keep that identity when the owner turns YOLO off.
      if (!meta.location && locationOf(meta) === 'docker' && meta.yoloScope) meta.projectScope ??= meta.yoloScope;
      if (patch.location !== undefined && patch.location !== locationOf(meta)) throw new RuntimeError(409, 'Start a new chat to select another workspace location.');
      if (patch.project !== undefined && patch.project !== meta.project) throw new RuntimeError(409, 'Start a new chat to select another project.');
      if (patch.title !== undefined) meta.title = title(patch.title);
      if (patch.archived !== undefined) meta.archived = patch.archived;
      if (patch.model !== undefined || patch.thinkingLevel !== undefined || patch.yolo !== undefined) {
        if ((await tx.doc(LiveDoc, conv.id)).run) throw new RuntimeError(409, 'Wait for this run to finish before changing settings.');
        if (patch.model !== undefined || patch.thinkingLevel !== undefined) {
          const agent = await tx.doc(AgentDoc, conv.id);
          const modelId = patch.model ?? `${agent.model?.provider}/${agent.model?.modelId}`;
          await configure(tx, conv.id, modelSettings(modelId, patch.thinkingLevel, agent.thinkingLevel));
        }
        if (patch.yolo !== undefined) {
          if (patch.yolo) {
            const scope = projectScope(meta);
            if (!scope) throw new RuntimeError(400, 'This chat has no current workspace.');
            meta.yoloScope = scope;
          } else delete meta.yoloScope;
        }
      }
      if (scheduled) await pause(tx);
    }, context);
    // A routine created while the chat was being archived is paused too.
    if (patch.archived && !scheduled && await hasRoutines(harness, conv.id)) await conv.commit(pause, context);
    return currentSnapshot(conv);
  }

  let index: ReturnType<typeof createTranscriptIndex> | undefined;
  let searches = Promise.resolve();
  async function search(query: string, archived = false) {
    if (closed) throw new RuntimeError(503, 'Pipal is shutting down.');
    query = query.trim();
    if (!query || query.length > searchQueryLimit) {
      throw new RuntimeError(400, `Enter a search query of 1 to ${searchQueryLimit} characters.`);
    }
    // Concurrent readers share the incremental index. Its update queue is separate
    // from input admission so a first-time backfill does not hold up a new message.
    const result = searches.then(async () => {
      const transcript = index ??= createTranscriptIndex();
      const chats = (await list()).filter(chat => chat.archived === archived);
      const changed = await harness.commit(async tx => {
        const ids: ConversationId[] = [];
        for (const chat of chats) {
          const id = Number(chat.id) as ConversationId;
          const latest = await tx.latestEntryId(id);
          if (latest !== undefined && latest > transcript.indexedThrough(chat.id)) ids.push(id);
        }
        return ids;
      }, context);
      for (const id of changed) {
        const conv = await harness.conversation(id, context);
        if (conv) await transcript.update(conv);
      }
      return transcript.search(chats, query);
    });
    searches = result.then(() => {}, () => {});
    return result;
  }

  // Serialize admissions, workspace decisions and deadline aborts. This process owns the store and accepts
  // one outstanding submission per conversation. Its durable receipt and deadline survive restarts.
  let line: Promise<unknown> = Promise.resolve();
  function exclusive<T>(operation: () => Promise<T>) {
    const result = line.then(operation);
    line = result.catch(() => {});
    return result;
  }
  const timers = new Map<SubmissionId, () => void>();
  let closed: Promise<void> | undefined;
  function disarm(submissionId: SubmissionId) {
    timers.get(submissionId)?.();
    timers.delete(submissionId);
  }
  // The time limit ends a run as a failure, not a stop, in the chat and in each specialist that the run waits on.
  async function markTimeLimit(tx: Tx, id: ConversationId) {
    (await tx.doc(Chat, id)).timeLimit = true;
  }
  async function budgetOwner(_tx: Tx, id: ConversationId) { return id; }

  async function runOnToolTime<T>(api: ToolExecutionApi, ctx: Context, limitMs: number, operation: () => Promise<T>) {
    if (!Number.isSafeInteger(limitMs) || limitMs < 1 || limitMs > 3_600_000) throw new Error('Invalid workspace tool timeout.');
    const root = await api.commit(async tx => {
      const id = await budgetOwner(tx, api.conversationId);
      const meta = await tx.doc(Chat, id);
      const startedAt = clock.now();
      if (meta.deadline <= startedAt) throw new Error('The run deadline has passed.');
      meta.toolTime = { startedAt, limitMs };
      return id;
    }, ctx);
    try {
      return await operation();
    } finally {
      if (!ctx.abortSignal?.aborted) {
        const inputs = await api.commit(async tx => {
          finishToolTime(await tx.doc(Chat, root), clock.now());
          return [...(await tx.doc(LiveDoc, root)).run?.inputs ?? []];
        }, ctx);
        // The timer may now be due earlier. An expiry waits for this tool to stop, so let it run after this call.
        void exclusive(() => checkRunDeadline(root, inputs)).catch(() => { /* Store errors end the harness. */ });
      }
    }
  }
  async function checkRunDeadline(root: ConversationId, inputs: readonly SubmissionId[]) {
    if (closed) return;
    const conv = await harness.conversation(root, context);
    if (conv) for (const input of inputs) await expire(conv, input);
  }
  // Read the current budget on every wake, including any time reserved for an active workspace operation.
  async function streamingReply(tx: Tx, id: ConversationId): Promise<boolean> {
    const live = await tx.doc(LiveDoc, id);
    if (live.generation?.message?.content.some(block => block.type === 'text' && block.text.length > 0)) return true;
    return false;
  }
  async function waitingForUser(tx: Tx, id: ConversationId) {
    const read = (id: ConversationId) => tx.doc(LiveDoc, id);
    if (await awaitingApproval(read, id)) return true;
    const children = (await tx.doc(Chat, id)).delegations ?? [];
    const tools = (await read(id)).tools ?? [];
    for (const child of children) {
      if (child.waiters?.some(waiter => tools.some(slot => slot.taskId === waiter && slot.status === 'sleeping'))
          && await awaitingApproval(read, child.child)) return true;
    }
    return false;
  }

  async function expire(conv: Conversation, submissionId: SubmissionId, recovering = false) {
    if (closed) return;
    // A chat without routines keeps no routines document. Only the scheduler, on this line, starts a routine's run.
    const scheduled = await hasRoutines(harness, conv.id);
    const state = await conv.commit(async tx => {
      const receipt = await tx.submission(submissionId);
      if (receipt?.status !== 'placed') return;
      const meta = await tx.doc(Chat, conv.id);
      const deadline = meta.deadline + (meta.toolTime?.limitMs ?? 0) + (meta.delegationWait ? meta.delegationWait.until - meta.delegationWait.start : 0);
      const now = clock.now();
      if (deadline > now) return deadline;
      // The decision arms the deadline again.
      if (await waitingForUser(tx, conv.id)) return;
      // A committed partial can survive a crash. Only a live reply earns the single finishing window.
      if (!recovering && meta.replyGraceMs && deadline + meta.replyGraceMs > now && await streamingReply(tx, conv.id)) {
        meta.deadline += meta.replyGraceMs;
        delete meta.replyGraceMs;
        return meta.deadline;
      }
      await markTimeLimit(tx, conv.id);
      if (scheduled) {
        const run = (await tx.doc(LiveDoc, conv.id)).run;
        await routines.timeLimit(tx, conv.id, [submissionId, ...run?.inputs ?? []]);
        if (run && options.routineNotifier && receipt.requestId?.startsWith('routine:')) {
          (await tx.doc(RoutineDeadline, conv.id, String(run.taskId), null)).expired = true;
        }
      }
      return 'expired';
    }, context);
    if (recovering) {
      if (state === 'expired') {
        const run = (await harness.snapshot(LiveDoc, conv.id, context))?.run;
        if (run) await harness.abortTask(run.taskId, context);
      }
      return state === 'expired';
    }
    if (state === 'expired') await conv.abort(context);
    else if (state !== undefined && !closed) {
      disarm(submissionId);
      timers.set(submissionId, clock.setTimer(() => {
        timers.delete(submissionId);
        return exclusive(() => expire(conv, submissionId)).catch(() => { /* Store errors end the harness. */ });
      }, Math.max(1, state - clock.now())));
    }
  }
  async function arm(conv: Conversation, submissionId: SubmissionId) {
    const submission = await harness.submission(submissionId, context);
    if (!submission || closed) return;
    void submission.wait(context).then(() => disarm(submissionId), () => disarm(submissionId));
    await expire(conv, submissionId);
  }
  async function previousSubmission(tx: Tx, conversationId: ConversationId, requestId: string, text: string, attachmentIds: readonly string[], textFiles: readonly TextFile[]) {
    const prior = await tx.submissionByRequest(conversationId, requestId);
    if (!prior) return;
    const entry = prior.entry && await tx.entry(prior.entry);
    const message = entry?.model?.[0];
    // Upload IDs identify immutable originals. A retry may prepare them differently after a model change.
    const sameInput = AttachmentMessage.is(entry)
      ? entry.data.text === text && entry.data.attachments.length === attachmentIds.length
        && entry.data.attachments.every((file, i) => file.id === attachmentIds[i])
        && (entry.data.textFiles?.length ?? 0) === textFiles.length
        && (entry.data.textFiles ?? []).every((file, i) => file.name === textFiles[i].name && file.text === textFiles[i].text)
      : attachmentIds.length === 0 && textFiles.length === 0 && message?.role === 'user' && message.content === text;
    if (!sameInput) throw new RuntimeError(409, 'Request ID was already used for another message.');
    return prior.id;
  }
  // Both manual and scheduled inputs use this admission transaction and the host's exclusive line.
  async function admission(tx: Tx, conv: Conversation, pending: HarnessInspection['submissions']) {
    const meta = await tx.doc(Chat, conv.id);
    if (meta.archived) throw new RuntimeError(409, 'Restore this conversation before sending.');
    const { run } = await tx.doc(LiveDoc, conv.id);
    if (run) throw new AdmissionBusy(409, 'This conversation is already running.', run.taskId);
    const agent = await tx.doc(AgentDoc, conv.id);
    const model = getModel(`${agent.model?.provider}/${agent.model?.modelId}`);
    if (pending.length >= maxConcurrentRuns) {
      // Delegated tasks have a separate bounded pool. Waiting parents and approval waits hold no run slot.
      let roots = 0;
      for (const submission of pending) {
        if ((await tx.conversation(submission.conversationId))?.owner) continue;
        if (await waitingForUser(tx, submission.conversationId)
            || (await tx.doc(LiveDoc, submission.conversationId)).tools?.some(tool => tool.name === 'wait_delegate' && tool.status === 'sleeping')) continue;
        if (++roots >= maxConcurrentRuns) throw new AdmissionBusy(429, 'The concurrent run limit has been reached.');
      }
    }
    async function place(draft: InputSubmissionDraft) {
      const id = await conv.admit(tx, draft);
      // Reapply current grants, including revocations. Pi records no change for equal values.
      await configure(tx, conv.id, grants(false, boundWorkspace(meta), locationOf(meta), meta.timezone));
      delete meta.delegationWait;
      meta.deadline = clock.now() + runTimeoutMs;
      meta.replyGraceMs = Math.min(runTimeoutMs, 90_000);
      delete meta.toolTime;
      delete meta.timeLimit;
      delete meta.closeoutRun;
      return id;
    }
    return { model, place };
  }
  async function prepareRoutineAdmission(conv: Conversation) {
    if (closed) return null;
    const { submissions } = await harness.inspect(context);
    return async (tx: Tx, item: { id: string; name: string; prompt: string }, scheduledAt: number) => {
      const { place } = await admission(tx, conv, submissions);
      return place({ type: 'input', content: item.prompt, whenBusy: 'reject',
        requestId: `routine:${item.id}:${scheduledAt}`,
        entry: { kind: RoutineMessage.kind, data: { routineId: item.id, name: item.name, scheduledAt } }
      });
    };
  }
  async function submit(id: string, text: string, requestId: string, attachments?: AttachmentBatch, textFiles: readonly TextFile[] = [], timezone?: string) {
    validateRequestId(requestId);
    const zone = validateTimezone(timezone);
    const attachmentIds = attachments?.ids ?? [];
    const modelText = formatMessageText(text, textFiles);
    if ((!modelText.trim() && !attachmentIds.length) || modelText.length > messageLimit || !requestId.length || requestId.length > 128) {
      throw new RuntimeError(400, 'Supply a message up to 32768 characters and a request ID up to 128 characters.');
    }
    if (requestId.startsWith('routine:')) throw new RuntimeError(400, 'Request IDs that start with routine: belong to scheduled prompts.');
    if (requestId.startsWith('resume:')) throw new RuntimeError(400, 'Request IDs that start with resume: belong to resumed responses.');
    let files: readonly PreparedAttachment[] = [];
    let preparedFor: boolean | undefined;
    async function admit() {
      if (closed) throw new RuntimeError(503, 'Pipal is shutting down.');
      const conv = await writable(id);
      const pending = await harness.inspect(context);
      const result = await conv.commit(async tx => {
        const prior = await previousSubmission(tx, conv.id, requestId, text, attachmentIds, textFiles);
        if (prior) return { id: prior, fresh: false };

        const { model, place } = await admission(tx, conv, pending.submissions);
        const supportsImages = model.input.includes('image');
        if (attachments && preparedFor !== supportsImages) {
          return { supportsImages, prepare: () => attachments.prepare(supportsImages) };
        }
        if (!supportsImages && files.some(file => file.parts.some(part => part.type === 'image'))) {
          throw new RuntimeError(400, 'Select a model that supports images to send this attachment.');
        }
        const content = files.length
          ? [...(modelText ? [{ type: 'text' as const, text: modelText }] : []), ...files.flatMap(file => file.parts)]
          : modelText;
        const entry = files.length || textFiles.length ? { kind: AttachmentMessage.kind, data: {
          text, ...(textFiles.length && { textFiles: [...textFiles] }),
          attachments: files.map(({ id, name, mimeType, mode }) => ({ id, name, mimeType, ...(mode && { mode }) }))
        } } : undefined;
        // Only a fresh accepted message updates the default. Replays and rejected sends
        // must not change the timezone of another request or create a duplicate message.
        if (zone) (await tx.doc(Chat, conv.id)).timezone = zone;
        const id = await place({ type: 'input', content, entry, requestId, whenBusy: 'reject' });
        return { id, fresh: true };
      }, context);
      if (result.fresh) await arm(conv, result.id);
      return result;
    }
    for (;;) {
      const result = await exclusive(admit);
      if (result.id !== undefined) return { id: String(result.id), requestId };
      // PDF extraction and rendering run outside the store transaction and the workspace admission lock.
      preparedFor = result.supportsImages;
      files = await result.prepare();
      if (files.length !== attachmentIds.length || files.some((file, i) => file.id !== attachmentIds[i])) {
        throw new Error('Prepared uploads differ from the originals.');
      }
    }
  }
  async function resume(id: string, runId: string) {
    if (!/^[1-9]\d*$/.test(runId) || !Number.isSafeInteger(Number(runId))) throw new RuntimeError(400, 'Invalid run ID.');
    const requestId = 'resume:' + runId;
    return exclusive(async () => {
      if (closed) throw new RuntimeError(503, 'Pipal is shutting down.');
      const conv = await writable(id);
      const { submissions } = await harness.inspect(context);
      const result = await conv.commit(async tx => {
        const prior = await tx.submissionByRequest(conv.id, requestId);
        if (prior) return { id: prior.id, fresh: false };
        const { place } = await admission(tx, conv, submissions);
        const live = await tx.doc(LiveDoc, conv.id);
        if (resumableTask(await tx.doc(Chat, conv.id), live) !== Number(runId)) {
          throw new RuntimeError(409, 'This response is no longer available to resume.');
        }
        let content = 'Continue the previous request from the saved conversation and tool results. Check the workspace before retrying an interrupted action.';
        const failure = live.runFailure;
        if (failure?.reason === 'aborted') {
          // Pi omits aborted assistant messages from model context. Supply the visible tail of this attempt only.
          const { items: [last] } = await tx.scanEntries({ conversationId: conv.id, minEntryId: failure.first }, 1);
          const partial = last?.byTaskId === failure.taskId && last.model?.find(message => message.role === 'assistant' && message.stopReason === 'aborted');
          const tail = partial ? contentText(partial.content).slice(-messageLimit / 2) : '';
          if (tail) content += '\nContinue from the end of your interrupted reply. Its last visible text was:\n' + JSON.stringify(tail);
        }
        const receipt = await place({ type: 'input', requestId, content, entry: { kind: ResumeMessage.kind }, whenBusy: 'reject' });
        return { id: receipt, fresh: true };
      }, context);
      if (result.fresh) await arm(conv, result.id);
      return { id: String(result.id), requestId };
    });
  }
  let unsubscribeLocations: (() => void) | undefined;
  function close() {
    if (closed) return closed;
    for (const stopTimer of timers.values()) stopTimer();
    closed = Promise.all([line, searches, changingLocations]).then(() => harness.close(context))
      .finally(unsubscribeLocations).finally(() => index?.close()).finally(() => providers.close()).finally(release);
    return closed;
  }
  async function interruptLocations(disabled: readonly WorkspaceLocation[]) {
    if (!disabled.length) return;
    const { tasks } = await harness.inspect(context);
    // Include independent delegated tasks even when their parent is idle.
    const chats = new Set(tasks.map(task => task.record.conversationId));
    const runs = await harness.commit(async tx => {
      const result = new Set<TaskId>();
      for (const id of chats) {
        const meta = await tx.doc(Chat, id);
        const location = locationOf(meta);
        if (!location || location === 'none' || !disabled.includes(location)) continue;
        for (const task of meta.delegations ?? []) if (task.status === 'running') task.stopping = true;
        const live = await tx.doc(LiveDoc, id);
        const hasWork = live.tools?.some(slot => slot.status !== 'done' && (
          approvalDetails(slot.details) || workspaceToolGranted(slot.name) ||
          workers.extension.tools?.some(tool => tool.name === slot.name)
        ));
        if (live.run && (hasWork || (await tx.conversation(id))?.owner)) result.add(live.run.taskId);
      }
      return [...result];
    }, context);
    // Mark these specific runs durably before a subsequent enable can restore access.
    for (const id of runs) await harness.abortTask(id, context);
  }
  let changingLocations = Promise.resolve();
  function setWorkspaceSettings(input: WorkspacePreferences) {
    // An SSH probe can take several seconds. Other chats can still submit messages or approve work.
    const write = changingLocations.then(async () => {
      if (!locations) throw new RuntimeError(404, 'Project workspace settings are unavailable.');
      if (closed) throw new RuntimeError(503, 'Pipal is shutting down.');
      const previous = locations.settings();
      const saved = await locations.save(input);
      await exclusive(() => interruptLocations(previous.enabled.filter(id => !saved.enabled.includes(id))));
      notifyLocations();
      return saved;
    });
    changingLocations = write.then(() => {}, () => {});
    return write;
  }
  try {
    if (locations) {
      unsubscribeLocations = locations.subscribe?.(notifyLocations);
      const preferences = locations.settings();
      // A restart may have interrupted a save after persistence but before cancelling parked calls.
      await interruptLocations(workspaceLocations.filter(id => !preferences.enabled.includes(id)));
    }
    await exclusive(async () => {
      const { submissions } = await harness.inspect(context);
      // Project commands are replay-unsafe. Return unused tool time before checking recovered deadlines.
      if (submissions.length) await harness.commit(async tx => {
        for (const { conversationId } of submissions) finishToolTime(await tx.doc(Chat, conversationId), clock.now());
      }, context);
      const recovered: { conv: Conversation; id: SubmissionId }[] = [];
      for (const pending of submissions) {
        const conv = await harness.conversation(pending.conversationId, context);
        if (!conv || !await harness.snapshot(Chat, conv.id, context)) continue;
        // Each conversation restores its own deadline, including independent workers.
        if (await conv.commit(async tx => await budgetOwner(tx, conv.id) === conv.id, context)) {
          if (!await expire(conv, pending.id, true)) recovered.push({ conv, id: pending.id });
        }
      }
      // Both submission waits and conversation aborts resume Pi's scheduler. Mark every expired run first.
      for (const { conv, id } of recovered) await arm(conv, id);
      harness.resume();
    });
  } catch (error) {
    await close(); throw error;
  }
  async function history(id: string, before: number) {
    if (!Number.isSafeInteger(before) || before < 1) throw new RuntimeError(400, 'Invalid history cursor.');
    const conv = await find(id);
    const page = await conv.entries({ maxEntryId: before as EntryId }, transcriptPageSize + 1, undefined, context);
    return { messages: messages(page.items.slice(0, transcriptPageSize).reverse()), before: page.items[transcriptPageSize]?.id };
  }
  let dmChat: Promise<Conversation> | undefined;
  return {
    get models() { return providers.catalog(); }, chatgpt: providers.chatgpt,
    async receiveDirectMessage(messageId: number, text: string) {
      const destination = options.directMessenger?.destination;
      if (!destination) throw new RuntimeError(400, 'Direct messages are disabled.');
      if (!Number.isSafeInteger(messageId) || messageId <= 0 || !text.trim() || text.length > messageLimit) {
        throw new RuntimeError(400, 'Invalid text message.');
      }
      // Keep one handle per bot and owner, even when its first messages arrive together.
      dmChat ??= createConversation({ title: 'Telegram' }, destination).catch(error => { dmChat = undefined; throw error; });
      const conv = await dmChat;
      await exclusive(async () => {
        if (closed) throw new RuntimeError(503, 'Pipal is shutting down.');
        const id = await direct.receive(harness, conv, { destination, messageId, text }, async (tx, submissions) => {
          const { place } = await admission(tx, conv, submissions);
          return place({ type: 'input', content: text, whenBusy: 'reject' });
        });
        if (id) await arm(conv, id);
      });
    },
    get workspaceSettings() { return locations?.settings(); },
    get unavailableWorkspaceExtensions(): readonly string[] {
      return locations && !locations.settings().enabled.some(id => locations.binding(id)) ? workspace!.extensions : [];
    },
    setWorkspaceSettings,
    get agent() {
      const prefs = locations?.settings();
      const backend = prefs ? at(prefs.defaultLocation ?? 'none') : workspace;
      const projectOptions = (item?: WorkspaceBinding) => ({
        ...(item?.projects && { projects: item.projects.map(p => p.id) }),
        ...(item?.openProject && { canCreateProjects: true as const })
      });
      const choices = prefs?.enabled.map(id => {
        const item = at(id);
        return { id, ...projectOptions(item), ...(!item && { unavailable: true as const }) };
      });
      return { model: agent.model ?? providers.defaultModel(), thinkingLevel: agent.thinkingLevel,
        ...(options.routineServiceCheck && { routineServiceChecks: true as const }),
        ...(workspaceAvailable() && {
          ...(choices && prefs && { locations: choices, defaultLocation: prefs.defaultLocation,
            ...(prefs.defaultYolo && { defaultYolo: true as const }) }),
          ...(backend && { workspace: true as const, ...projectOptions(backend) }) }) };
    },
    async cancelDelegation(parentId: string, childId: string) {
      const parent = await writable(parentId);
      try { await workers.cancel(parent, childId, context); }
      catch (error) {
        if (error instanceof Error && error.message === 'Choose a delegated task from this chat.') throw new RuntimeError(404, error.message);
        throw error;
      }
    },
    routines: { list: async (id: string) => listRoutines(harness, (await find(id)).id), listAll: () => listWorkspaceRoutines(harness),
      create: routines.create, edit: routines.edit, setPaused: routines.setPaused, remove: routines.remove },
    list, waitingForApproval, search, configure: patch, submit, resume, history, watch, close, closed: harness.closed,
    async create(input: ConversationInput = {}, requestId?: string) { return currentSnapshot(await createConversation(input, requestId)); },
    async get(id: string) { return currentSnapshot(await find(id)); },
    async webArtifact(id: string, artifactId: string) {
      const data = await artifactData(id, artifactId);
      if (!data || !('html' in data)) throw new RuntimeError(404, 'Web artifact not found.');
      return data;
    },
    async downloadArtifact(id: string, artifactId: string) {
      const data = await artifactData(id, artifactId);
      if (!data) throw new RuntimeError(404, 'Artifact not found.');
      return data;
    },
    async sessionInfo(id: string) {
      return readSessionInfo(await find(id), databasePath, (provider, model) => providers.recordedModel(provider, model)?.cost.cacheRead);
    },
    /** Decide the request that `task` waits on, only while it sleeps on `park`, the park of the request the user saw. */
    async approveWorkspace(id: string, task: string, allow: boolean, park: number) {
      const conv = await find(id);
      const taskId = Number(task) as TaskId;
      if (!/^[1-9][0-9]*$/.test(task) || !Number.isSafeInteger(taskId)) throw new RuntimeError(404, 'Workspace approval not found.');
      await exclusive(async () => {
        const run = await conv.commit(async tx => {
          const slot = (await tx.doc(LiveDoc, conv.id)).tools?.find(item => item.taskId === taskId && item.status === 'sleeping');
          const request = slot && approvalDetails(slot.details);
          const record = request && await tx.task(taskId);
          if (!record || record.abortRequested || record.conversationId !== conv.id || record.state.status !== 'sleeping') return;
          // The call sleeps on the workspace it asked under, which may be a previous one.
          const key = record.state.signals?.find(item => item.signal === WorkspaceDecision.name)?.key;
          if (key === undefined) return;
          // The call may have asked again since the user saw the request, for example after an approval under an earlier workspace.
          const current = decisionPark(key, request.workspaceScope);
          if (current !== park || (request.park ?? current) !== park) return 'changed';
          // A specialist shares its parent's budget. Delegation is one level deep.
          const root = await budgetOwner(tx, conv.id);
          if (await tx.signal(taskId, WorkspaceDecision, key, { allow }) !== 'delivered') return;
          const now = clock.now();
          (await tx.doc(Chat, root)).deadline += Math.max(0, now - (request.requestedAt ?? record.startedAt ?? now));
          return { root, inputs: [...(await tx.doc(LiveDoc, root)).run?.inputs ?? []] };
        }, context);
        if (run === 'changed') throw new RuntimeError(409, 'This workspace request changed. Review the current request.');
        if (!run) throw new RuntimeError(409, 'This workspace action is no longer awaiting approval.');
        await checkRunDeadline(run.root, run.inputs);
      });
    },
    async stop(id: string, runId?: string) {
      const conv = await writable(id);
      if (runId === undefined) return conv.abort(context);
      if (!/^[1-9]\d*$/.test(runId) || !Number.isSafeInteger(Number(runId))) throw new RuntimeError(400, 'Invalid run ID.');
      const run = (await harness.snapshot(LiveDoc, conv.id, context))?.run;
      if (!run || String(run.taskId) !== runId) return;
      // The run can end after the read. Aborting this task can never stop its successor.
      await harness.abortTask(run.taskId, context);
      await harness.waitForTask(run.taskId, context);
    }
  };
}
export type PipalRuntime = Awaited<ReturnType<typeof createRuntime>>;
