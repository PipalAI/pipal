import {
  approvalDetails, approvalKey, approvalPark, awaitingApproval, waitingForUser, WorkspaceDecision, type ApprovalPark
} from './workspace-approval.ts';
import { addAbortListener } from 'node:events';
import { resolve } from 'node:path';
import { BACKGROUND_CONTEXT as context, createContextKey, withAbortSignal, withContextValue, type Context } from '@earendil-works/chord/context';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { attachmentMessage, sameAttachments, type PreparedAttachment } from './attachments.ts';
import { measureContext } from './context-window.ts';
import {
  AgentDoc, CompactionEntry, Harness, InboxDoc, LiveDoc, configure, createRegistry, defineDoc, defineDocFamily,
  type InboxItem, type InputSubmissionDraft, type AgentChange, type AgentState, type Conversation, type ConversationHandle, type ConversationView, type ConversationId,
  type Cursor, type DocumentWatch, type EntryId, type EntryRecord, type Extension, type LiveState, type SubmissionId, type SubmissionRecord, type TaskId, type TaskInspection, type ToolSlot, type Tx,
  type ToolExecutionApi, type WatchCall
} from '@earendil-works/pi-durable';
import { checkSearchFallback, createHostedSearchExtension } from './hosted-search.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { attachmentInstruction, createTurnContext, followUpInput, questionInput, rememberInputs } from './turn-budget.ts';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type {
  AttachmentInput, ChatMessage, QuestionReply, ConversationInput, ConversationPatch, ConversationSnapshot, ConversationSummary, ConversationSearchResult, AgentConfig, ThinkingLevel,
  WorkspaceApprovalRequest, WorkspaceChoice, WorkspaceLocation, WorkspacePreferences, WorkspaceSettings
} from './contracts.ts';
import { attachmentCount, defaultDevelopmentProject, developmentProjectName, formatMessageText, messageLimit, publicWebSearchTool, questionTool, requiresInteractiveSession, searchQueryLimit, visibleArguments, workspaceName, workspaceLocationLabels, workspaceLocations } from './contracts.ts';
import { createWorkers } from './workers.ts';
import { clientIdentity, modelRegistry, type ModelRegistryOptions } from './models.ts';
import { apiProviders } from './api-models.ts';
import { Chat, checkWorkspaceRevision, delegateParentId, revealControls, selectedModel, workspacePin, type Metadata, type WorkspacePin } from './chat.ts';
import {
  AttachmentMessage, ResumeMessage, RoutineMessage, WorkspaceChange, isAttachmentInput, messages, resumableTask, snapshot, summary,
  topLevelPages, transcriptPageSize, type SpecialistRequests
} from './view.ts';
import { acquireStoreLock } from './store-lock.ts';
import { createSessionInfoReader } from './session-info.ts';
import { createTranscriptIndex } from './transcript-search.ts';
import { findArtifact } from './web-artifacts.ts';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { modelFailure } from './model-failure.ts';
import { taskFaultEvent } from './fault-log.ts';
import { createRoutines, hasRoutines, routineReader, type AdmitRoutine, type RoutineServiceCheck } from './routines.ts';
import { routineDeadline, type RoutineNotifier } from './routine-notifications.ts';
import { createDirectMessages, type DirectMessenger } from './direct-messages.ts';
import { createAutoTitles } from './auto-titles.ts';
import { createQuestions, isQuestionAnswer, questionReply, questionResponse, questionsFrom } from './questions.ts';
import { validateTimezone, wallClockTimer } from './routine-schedule.ts';

export { RuntimeError } from './errors.ts';
export { ChatGPTAccountMismatch } from './credentials.ts';
export { NoEligibleModels } from './models.ts';
export { nextOccurrence } from './routine-schedule.ts';
export type * from './contracts.ts';
export type { RoutineNotification, RoutineNotifier } from './routine-notifications.ts';
export type { DirectMessenger } from './direct-messages.ts';

export { modelFilename, type PreparedAttachment } from './attachments.ts';

interface SubmitOptions {
  expectedModel?: string;
  timezone?: string;
  workspaceRevision?: number;
  steerId?: string;
  allowQuestions?: boolean;
  attachments?: readonly AttachmentInput[];
  prepare?(ids: readonly string[], supportsImages: boolean): Promise<readonly PreparedAttachment[]>;
}

// One indexed receipt per keyed creation, written in the same commit as the chat.
const ChatCreation = defineDocFamily<{ id?: ConversationId; input?: string; location?: WorkspaceChoice; defaultYolo?: true }, null>({
  kind: 'pipal.chat-creation', scope: 'session', family: true, version: 1,
  initial: () => ({}), checkpointWhen: () => true
});
// Pin order is independent of chat age, even when two pins land in the same millisecond.
const PinClock = defineDoc<{ last: number }>({
  kind: 'pipal.pin-clock', scope: 'session', version: 1, initial: () => ({ last: 0 }), checkpointWhen: () => true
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
  apiModels?: readonly string[];
  agent?: AgentConfig;
  extensions?: readonly Extension[];
  delegationEnabled?: boolean;
  routinesEnabled?: boolean;
  questionsEnabled?: boolean;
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

function validateRunId(id: string) {
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new RuntimeError(400, 'Invalid run ID.');
}

/** Acquire exclusive ownership before loading host modules or opening any store. */
export async function createRuntime(options: RuntimeOptions,
  initialize?: () => Promise<Pick<RuntimeOptions, 'agent' | 'extensions' | 'workspaceApproval'>>) {
  const release = acquireStoreLock(options.dataDir);
  let providers: ReturnType<typeof modelRegistry> | undefined;
  try {
    const resolved = { ...options, ...await initialize?.() };
    providers = modelRegistry(resolved, resolved.apiModels?.length ? await apiProviders(resolved.apiModels) : undefined);
    return await openRuntime(resolved, providers, release);
  } catch (error) {
    try { await providers?.close(); } finally { release(); }
    throw error;
  }
}

async function openRuntime(options: RuntimeOptions, providers: ReturnType<typeof modelRegistry>, release: () => void) {
  const {
    delegationEnabled = true, routinesEnabled = true, questionsEnabled = true,
    maxTurns = 20, maxConcurrentRuns = 2, workerMaxTurns = 100, workerTimeoutMs = 1_200_000, runTimeoutMs = 1_200_000, clock = systemClock
  } = options;
  const extensions = [...options.extensions ?? []];
  const publicWeb = extensions.find(extension => extension.name === 'pipal.public-web');
  if (options.hostedSearchEnabled) extensions.push(createHostedSearchExtension(!!publicWeb));
  // Resolve capabilities once, after host modules have loaded. The readers share a tool name.
  const enabled = extensions.some(ext => ext.name === 'pipal.coding')
    ? extensions.filter(ext => ext.name !== 'pipal.project-read') : extensions;
  const agent = options.agent ?? defaultAgent;
  const workspace = options.workspaceApproval;
  const locations = workspace?.locations;
  function workspaceAvailable() {
    return !!workspace && enabled.some(ext => workspace.extensions.includes(ext.name));
  }
  function at(location?: WorkspaceChoice) {
    if (location === 'none') return;
    if (!locations) return workspace;
    return location ? locations.binding(location) : undefined;
  }
  function boundWorkspace(meta: WorkspacePin) {
    const backend = at(meta.location);
    if (!backend) return;
    if (backend.projects) return backend.projects.some(p => p.id === meta.project && p.scope === meta.projectScope) ? backend : undefined;
    if (meta.project) return;
    const scope = meta.location === 'docker' ? backend.scope : undefined;
    if (meta.projectScope === scope) return backend;
  }
  function projectScope(meta: WorkspacePin, backend = boundWorkspace(meta)) {
    if (backend && workspaceAvailable()) return meta.projectScope ?? backend.scope;
  }
  function executionWorkspace(meta: Metadata): WorkspacePin & { yoloScope?: string } {
    return meta.routineWorkspace ?? meta;
  }
  function workspaceStatus(meta: Metadata) {
    const { location } = meta;
    const backend = boundWorkspace(meta);
    return {
      ...(location && { location, ...(location !== 'none' && !backend && { workspaceUnavailable: true as const }) }),
      ...(meta.yoloScope && backend && meta.yoloScope === projectScope(meta, backend) && { yolo: true as const })
    };
  }
  for (const [key, value] of Object.entries({ maxTurns, maxConcurrentRuns, runTimeoutMs, workerMaxTurns, workerTimeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`Invalid runtime limit: ${key}`);
  }

  const registry = createRegistry();
  const questions = createQuestions(questionsEnabled);
  registry.install(questions);
  const turnBudget = createTurnContext(() => harness, workspace?.extensions, questionsEnabled);
  registry.install(turnBudget);
  async function authorizeDelegate(tx: Tx, parentId: ConversationId) {
    if (!delegationEnabled || (await tx.conversation(parentId))?.owner ||
      requiresInteractiveSession((await tx.doc(AgentDoc, parentId)).model?.provider)) throw new Error('This chat cannot delegate tasks.');
  }
  async function delegationParent(tx: Tx, child: ConversationId) {
    const id = await delegateParentId(tx, child);
    if (!id) return;
    const meta = await tx.doc(Chat, id);
    return { id, meta, stopping: meta.delegations?.some(task => task.child === child && task.stopping) };
  }
  function workerSettings(meta: WorkspacePin) {
    return { ...grants(true, boundWorkspace(meta), meta.location),
      maxTurns: Math.min(workerMaxTurns, agent.maxTurns ?? workerMaxTurns) };
  }
  async function prepareChild(tx: Tx, parentId: ConversationId, parent: Metadata, childId: ConversationId, title: string) {
    if (!parent.delegations?.length) revealControls(await tx.doc(AgentDoc, parentId), workerControls);
    // Pi copies the owner's model, effort and filters. A child selects neither built-in extension.
    const childAgent = await tx.doc(AgentDoc, childId);
    revealControls(childAgent, workerControls);
    revealControls(childAgent, routines.controls);
    const pin = executionWorkspace(parent);
    await configure(tx, childId, workerSettings(pin));
    const child = await tx.doc(Chat, childId);
    Object.assign(child, workspacePin(pin), { title, createdAt: Date.now() });
    if (parent.timezone) child.timezone = parent.timezone;
    const scope = projectScope(pin);
    if (scope && pin.yoloScope === scope) child.yoloScope = scope;
  }
  const workers = createWorkers({
    maxWorkers: maxConcurrentRuns, now: clock.now,
    authorize: authorizeDelegate, prepare: prepareChild,
    async beginBudget(tx, id, parent, parentId) {
      const meta = await tx.doc(Chat, id);
      meta.timezone = parent.timezone;
      // Pi copies the parent's model at creation. A follow-up may be on a different provider.
      const owner = await tx.doc(AgentDoc, parentId);
      const changed = selectedModel(owner) !== selectedModel(await tx.doc(AgentDoc, id));
      await configure(tx, id, { ...workerSettings(meta),
        ...(changed && { model: owner.model, thinkingLevel: owner.thinkingLevel ?? null }) });
      beginRun(meta, workerTimeoutMs);
    },
    finishWait: id => exclusive(() => checkRunDeadline(id))
  });
  registry.install(workers.extension);
  const routines = createRoutines({
    enabled: routinesEnabled, notifier: options.routineNotifier, checkService: options.routineServiceCheck,
    writable, exclusive, prepare: prepareRoutineAdmission
  });
  registry.install(routines.extension);
  const workerControls = (workers.extension.tools ?? []).filter(tool => tool.name !== 'delegate');
  const initiallyHidden = [...(routinesEnabled ? routines.controls : []), ...(delegationEnabled ? workerControls : [])];
  const direct = createDirectMessages(options.directMessenger);
  registry.install(direct.extension);
  // Pi calls execute again on a parked wake or a replay-safe recovery, without
  // rerunning beforeTool. Check the current allowlist at that same execution boundary.
  for (const extension of extensions) {
    if ([routines.extension.name, workers.extension.name, turnBudget.name, direct.extension.name, questions.name].includes(extension.name)) throw new Error(extension.name + ' is reserved by the runtime.');
    if (extension.tools?.some(tool => tool.name === questionTool)) throw new Error(questionTool + ' is reserved by the runtime.');
    const scope = workspace?.extensions.includes(extension.name) ? workspace.scope : undefined;
    registry.install({
      ...extension,
      tools: extension.tools?.map(tool => ({
        ...tool,
        ...(scope !== undefined && tool.name !== 'read' && { callers: tool.callers?.filter(caller => caller === 'model') ?? ['model'] as const }),
        async execute(args, api, ctx) {
          const wake = api.wake;
          let approved: ApprovalPark | undefined;
          if (wake?.reason === 'signal' && wake.signal === WorkspaceDecision.name) {
            // The result keeps no copy of the arguments the user reviewed.
            await api.details({}, ctx);
            approved = approvalPark(api.checkpoint, wake.key);
            const decision = approved && await api.readSignal(WorkspaceDecision, wake.key, ctx);
            if (decision?.kind !== 'value') throw new Error('Invalid workspace decision.');
            if (decision.value.allow !== true) throw new Error('The user denied this workspace action.');
          }
          const chat = scope === undefined ? undefined : await api.snapshot(Chat, api.conversationId, ctx);
          const meta = chat && executionWorkspace(chat);
          // Read cancellation and the parent's current grant together before each execution.
          const { location, bound, autoScope } = await api.commit(async tx => {
            const parent = await delegationParent(tx, api.conversationId);
            if (parent?.stopping) {
              throw new Error('This delegated task has been cancelled.');
            }
            if (extension === publicWeb && tool.name === publicWebSearchTool) await checkSearchFallback(tx, api.conversationId);
            if (scope === undefined) return {};
            const location = meta?.location;
            const backend = meta && boundWorkspace(meta);
            const bound = meta && backend && projectScope(meta, backend);
            if (!bound) {
              if (location && location !== 'none') throw new Error(workspaceLocationLabels[location] + ' is unavailable for this chat. Check Project workspace in Settings.');
              throw new Error('This chat has no current workspace binding. Select an available workspace in the composer.');
            }
            const supported = backend.toolNames;
            if (supported && !supported.includes(tool.name)) throw new Error('This tool is unavailable in the selected workspace.');
            if (parent) await authorizeDelegate(tx, parent.id);
            // A routine in an older workspace can never revive a child's pre-switch grant.
            const inherited = !parent || (parent.meta.workspaceRevision === meta.workspaceRevision && parent.meta.yoloScope === meta.yoloScope);
            const autoScope = inherited ? meta.yoloScope : undefined;
            return { location, bound, autoScope };
          }, ctx);
          const readOnly = tool.name === 'read' || (extension.name === 'pipal.bash' && tool.name === 'background_jobs');
          const gate = readOnly ? undefined : bound;
          let toolContext = bound ? withContextValue(developmentProject, bound, ctx) : ctx;
          if (bound && location && location !== 'none') toolContext = withContextValue(executionLocation, location, toolContext);
          // An approval given under a previous workspace never runs here: the call asks again, on a key of its own.
          if (gate !== undefined && autoScope !== gate && approved?.workspaceScope !== gate) {
            // The details name the park, so a decision applies only to the request that the user saw.
            const park = (approved?.parks ?? 0) + 1;
            await api.details({ workspaceScope: gate, arguments: JSON.stringify(args, null, 2), requestedAt: clock.now(), park }, ctx);
            return { kind: 'sleep', signals: [WorkspaceDecision.key(approvalKey(gate, park))], checkpoint: { workspaceScope: gate, parks: park } };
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
  function grants(isChild: boolean, backend?: WorkspaceBinding, location?: WorkspaceChoice, provider?: string) {
    const selected = enabled.filter(ext => (!locations && location !== 'none') || backend || !workspace?.extensions.includes(ext.name));
    let instructions = agent.instructions;
    if (provider === 'opencode-go') {
      instructions += '\n\nWork directly in this chat. Scheduling and delegation are unavailable.';
    } else if (isChild) {
      instructions += '\n\nReturn your result, evidence and any blockers to the parent. Leave scheduling to the parent chat.';
    } else {
      instructions += '\n\nUse Pipal Routines for scheduling. Do not substitute a cron job, timer or service unless explicitly requested.';
      if (routinesEnabled) {
        selected.push(routines.extension);
        instructions += ' Use create_routine for future work. Check list_routines before retrying or changing a schedule. Confirm the saved schedule, timezone and next run.';
        if (options.routineServiceCheck) instructions += ' For Pipal host service changes, use a cron routine with a service condition.';
      } else {
        instructions += ' Scheduling tools are off. Offer a prompt and schedule for the user to enter in Routines → New routine.';
      }
      if (delegationEnabled) {
        selected.push(workers.extension);
        instructions += '\n\nDelegate only when independent work benefits from parallelism. Continue your own work, then collect and verify results. Stopping your reply leaves tasks running. Cancel unneeded tasks.';
      }
    }
    const names = backend?.toolNames;
    const unsupported = names && selected.filter(ext => workspace?.extensions.includes(ext.name))
      .flatMap(ext => (ext.tools ?? []).filter(tool => !names.includes(tool.name)));
    return { instructions, extensions: [...selected, turnBudget], ...(locations && { tools: unsupported?.length ? { remove: unsupported } : null }) };
  }
  function settings(input: ConversationInput, backend?: WorkspaceBinding, location?: WorkspaceChoice): AgentChange {
    const turnLimit = options.maxTurns === undefined && workspaceAvailable() ? 50 : maxTurns;
    const selection = modelSettings(input.model ?? agent.model ?? providers.defaultModel(), input.thinkingLevel, agent.thinkingLevel);
    if (!input.model && requiresInteractiveSession(selection.model?.provider)) throw new RuntimeError(400, 'Select OpenCode Go in the chat’s Runtime settings.');
    return {
      ...selection,
      ...grants(false, locations || location === 'none' ? backend : workspace, location, selection.model?.provider),
      ...(initiallyHidden.length && { modelTools: { remove: initiallyHidden } }),
      maxTurns: Math.min(agent.maxTurns ?? turnLimit, turnLimit)
    };
  }
  function workspaceToolGranted(name: string) {
    return !!workspace && extensions.some(extension => workspace.extensions.includes(extension.name)
      && !!extension.tools?.some(tool => tool.name === name));
  }
  // A call parked under a previous workspace, or for a host that disabled the tool, is stale. It can still
  // be decided: deny ends it, and approve makes it ask again or fail.
  function approvalRequest(meta: Metadata, slot: ToolSlot): WorkspaceApprovalRequest | undefined {
    if (slot.status !== 'sleeping' || slot.taskId === undefined) return;
    const request = approvalDetails(slot.details);
    if (!request) return;
    const pin = executionWorkspace(meta);
    const current = request.workspaceScope === projectScope(pin) && workspaceToolGranted(slot.name);
    return { taskId: String(slot.taskId), park: request.park, ...visibleArguments(request.arguments),
      ...(pin.location && { location: pin.location, workspaceName: workspaceName(pin.location, pin.project) }),
      ...(!current && { stale: true }) };
  }
  const databasePath = resolve(options.dataDir, 'durable.sqlite');
  const readSessionInfo = createSessionInfoReader(databasePath, providers.recordedModel);
  settings({ thinkingLevel: agent.thinkingLevel });
  const restartLimit = 3;
  const harness = await Harness.open(await openNodeSqliteStorage(databasePath), {
    models: providers.models, identity: clientIdentity, registry, setTimer: wallClockTimer,
    // Pi never runs a faulted task again, such as a routine alarm. Log it and a task's own error report, without user content.
    onReport: report => {
      const event = taskFaultEvent(report);
      if (event) console.error(JSON.stringify(event));
    },
    settings: {
      steeringMode: 'all', afterFailedRun: 'withdraw',
      // Go can summarize during an active turn. Avoid sending a separate request after the reply.
      compaction: { modelOverrides: Object.fromEntries(providers.models.getModels('opencode-go')
        .map(model => ['opencode-go/' + model.id, { backgroundTokens: 0 }])) },
      extensions: [], stream: { timeoutMs: Math.min(runTimeoutMs, 90_000), maxRetries: 0 },
      retry: {
        maxRetries: 2, baseDelayMs: 250, maxAgentDelayMs: 5_000,
        preventsReplay(event) {
          if (event.type === 'done') return false;
          if (event.type === 'error') {
            // Pi can mistake a gateway's "Provider returned error" or a token count of 500 for a transient failure.
            const { reason } = modelFailure(event.error.errorMessage);
            if (reason === 'authentication' || reason === 'quota' || reason === 'request_rejected') return true;
          }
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
      restartLimit, toolExecution: 'sequential', contextRetentionMs: 60_000
    }
  }, context);

  const routineLists = routineReader(harness);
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

  // Show child approvals even when the parent isn't waiting for the child.
  function activeDelegations(meta: Metadata) {
    return meta.delegations?.filter(task => task.status === 'running').map(task => task.child) ?? [];
  }
  async function specialistRequests(children: ConversationId[], watches?: ReadonlyMap<ConversationId, DocumentWatch<LiveState>>) {
    const requests = new Map<ConversationId, { name: string; approval: WorkspaceApprovalRequest }[]>();
    for (const child of children) {
      // A watch keeps its last value on retirement. Confirm a possible request against current state.
      const watch = watches?.get(child);
      if (watch && !watch.value.tools?.some(slot => slot.status === 'sleeping')) continue;
      const [chat, live] = await Promise.all([harness.snapshot(Chat, child, context), harness.snapshot(LiveDoc, child, context)]);
      if (!chat || !live?.tools) continue;
      const approvals = [];
      for (const slot of live.tools) {
        const approval = approvalRequest(chat, slot);
        if (approval) approvals.push({ name: slot.name, approval });
      }
      if (approvals.length) requests.set(child, approvals);
    }
    return requests;
  }
  // Reopening a watch reads fresh objects for the same immutable entries. Keep
  // just the counters for recent entry IDs, never the entries or their attachments.
  type Measurement = Awaited<ReturnType<typeof measureContext>>;
  const measurements = new Map<EntryId, Measurement>();
  async function contextMeasurement(conv: Conversation, view: ConversationView) {
    const tail = view.entries.at(-1);
    let measured = tail && measurements.get(tail.id);
    if (tail && !measured) {
      measured = await measureContext(conv, view);
      measurements.set(tail.id, measured);
      if (measurements.size > 64) measurements.delete(measurements.keys().next().value!);
    }
    return measured;
  }
  function readSnapshot(meta: Metadata, view: ConversationView, measured: Measurement | undefined, requests?: SpecialistRequests, transcript?: ChatMessage[]) {
    const ref = (view.docs['pi.agent'] as AgentState).model;
    const limit = ref && providers.recordedModel(ref.provider, ref.modelId)?.contextWindow;
    return snapshot(meta, view, {
      used: measured?.used ?? 0, limit: limit && limit > 0 ? limit : null,
      source: ref && measured?.reportedModel === `${ref.provider}/${ref.modelId}` ? 'reported' : 'estimated'
    }, workspaceStatus(meta), approvalRequest, requests, transcript, questionsEnabled);
  }
  const locationListeners = new Set<() => void>();
  function notifyLocations() {
    for (const notify of locationListeners) notify();
  }
  async function* watch(id: string, signal: AbortSignal): AsyncGenerator<ConversationSnapshot> {
    const conv = await find(id);
    const ctx = withAbortSignal(signal, context);
    const view = await conv.watch(ctx, { min: transcriptPageSize });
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
        let measured: Measurement | undefined;
        while (!ended && !signal.aborted) {
          const send = changedHere;
          changedHere = false;
          const current = view.value;
          const metadata = meta.value;
          const children = activeDelegations(metadata);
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
          const requests = children.length ? await specialistRequests(children, specialists) : undefined;
          const key = requests?.size ? JSON.stringify([...requests]) : '';
          if (send || key !== shown) {
            shown = key;
            // Keep immutable rows on append so SSE skips projecting and comparing old tool arguments.
            const { entries } = current;
            if (entries !== previousEntries) {
              if (transcript && previousEntries?.every((entry, i) => entries[i] === entry)) {
                transcript = transcript.concat(messages(entries.slice(previousEntries.length)));
              } else transcript = messages(entries);
              previousEntries = entries;
              // A live watch can outlast the shared cache. Keep its counters with its entry window.
              measured = await contextMeasurement(conv, current);
            }
            yield readSnapshot(metadata, current, measured, requests, transcript);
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
      const children = activeDelegations(meta);
      const current = view.value;
      const requests = children.length ? await specialistRequests(children) : undefined;
      return readSnapshot(meta, current, await contextMeasurement(conv, current), requests);
    } finally { await view.stop(); }
  }

  function resolveProject(backend: WorkspaceBinding | undefined, requested?: string, checked?: WorkspaceBinding) {
    if (checked && backend !== checked) throw new RuntimeError(409, 'The workspace changed while opening the project. Review the selected location and retry.');
    const projects = backend?.projects;
    const canOpen = projects && backend?.openProject;
    const name = requested ?? (canOpen ? defaultDevelopmentProject : projects?.[0]?.id);
    const project = projects?.find(p => p.id === name);
    if (name !== undefined && (!project || (locations && canOpen && !checked))) {
      if (!backend || !canOpen) throw new RuntimeError(400, 'Select an available development project.');
      if (!developmentProjectName.test(name)) throw new RuntimeError(400, 'Use a project name of 1 to 64 characters, starting with a letter or number. Spaces, hyphens and underscores are allowed.');
      return { open: name, backend };
    }
    return { project };
  }
  function bindProject(meta: Metadata, location: WorkspaceChoice | undefined, backend?: WorkspaceBinding,
    project?: { id: string; scope: string }) {
    delete meta.project;
    delete meta.projectScope;
    if (location) meta.location = location;
    if (project) { meta.project = project.id; meta.projectScope = project.scope; }
    else if (location === 'docker' && backend) meta.projectScope = backend.scope;
  }
  async function createConversation(input: ConversationInput, requestId?: string) {
    validateRequestId(requestId);
    let location = input.location;
    let checked: WorkspaceBinding | undefined;
    let defaultYolo: boolean | undefined;
    const save = () => harness.commit(async tx => {
      const receipt = requestId ? await tx.doc(ChatCreation, requestId.toLowerCase(), null) : undefined;
      const preferences = locations?.settings();
      const retry = receipt?.input !== undefined;
      defaultYolo ??= (retry ? receipt : preferences)?.defaultYolo === true;
      // With the default on, omission differs from an explicit choice.
      const signature = receipt && JSON.stringify({
        title: input.title, autoTitle: input.autoTitle || undefined, model: input.model, thinkingLevel: input.thinkingLevel,
        yolo: input.yolo ?? (defaultYolo ? null : false), project: input.project, location: input.location
      });
      if (retry && receipt.input !== signature) {
        throw submissionConflict('Request ID was already used for another conversation.');
      }
      if (receipt?.id !== undefined) return receipt.id;
      const eligible = workspaceAvailable();
      if (retry) location = receipt.location;
      else if (preferences) location ??= eligible ? preferences.defaultLocation ?? 'none' : 'none';
      const backend = eligible ? at(location) : undefined;
      if (location && location !== 'none' && (!locations || !eligible)) throw new RuntimeError(400, 'This chat cannot use the selected workspace.');
      if (locations && location !== 'none' && !backend) {
        const name = location ? workspaceLocationLabels[location] : 'The original workspace';
        throw new RuntimeError(409, name + ' is unavailable. Choose an enabled location or check Project workspace in Settings.');
      }
      if (input.yolo && !backend) throw new RuntimeError(400, 'This chat has no available workspace.');
      const changes = settings(input, backend, location);
      const chatTitle = title(input.title ?? 'New conversation');
      if (receipt && !retry) {
        receipt.input = signature;
        if (location) receipt.location = location;
        if (defaultYolo) receipt.defaultYolo = true;
      }
      const result = resolveProject(backend, input.project, checked);
      if (result.open !== undefined) return result;
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await configure(tx, id, changes);
      const meta = await tx.doc(Chat, id);
      meta.title = chatTitle;
      if (input.autoTitle) meta.autoTitleTurns = 0;
      meta.createdAt = Date.now();
      bindProject(meta, location, backend, result.project);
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
  async function list(signal?: AbortSignal) {
    const items: ConversationSummary[] = [];
    for await (const page of topLevelPages(harness, signal)) {
      for (const { id } of page) {
        const meta = await harness.snapshot(Chat, id, context);
        if (meta) items.push(summary(id, meta, (await harness.snapshot(AgentDoc, id, context))!, workspaceStatus(meta)));
      }
    }
    return items;
  }
  async function chatSummary(tx: Tx, id: ConversationId, meta: Metadata) {
    return summary(id, meta, await tx.doc(AgentDoc, id), workspaceStatus(meta));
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
          const parent = await delegationParent(tx, task.conversationId);
          if (!parent?.stopping) roots.add(parent?.id ?? task.conversationId);
        }
        cursor = page.next;
      } while (cursor);
      const rows: ConversationSummary[] = [];
      for (const id of roots) rows.push(await chatSummary(tx, id, await tx.doc(Chat, id)));
      return rows;
    }, context);
  }
  async function switchWorkspace(conv: Conversation, location: WorkspaceChoice, patch: ConversationPatch) {
    if (!locations || !workspaceAvailable()) throw new RuntimeError(400, 'Workspace selection is unavailable.');
    if (patch.yolo || patch.model !== undefined || patch.thinkingLevel !== undefined || patch.archived !== undefined
        || patch.pinned !== undefined || patch.title !== undefined) {
      throw new RuntimeError(400, 'Switch workspaces separately from other chat settings.');
    }
    let revision = patch.workspaceRevision;
    const save = (checked?: WorkspaceBinding) => conv.commit(async tx => {
      const meta = await tx.doc(Chat, conv.id);
      revision ??= meta.workspaceRevision ?? 0;
      checkWorkspaceRevision(meta, revision);
      const previous = meta.location ?? 'none';
      if (previous === location) {
        if (patch.project !== undefined && patch.project !== meta.project) throw new RuntimeError(409, 'Start a new chat to select another project in this workspace.');
        return chatSummary(tx, conv.id, meta);
      }
      if (meta.archived) throw new RuntimeError(409, 'Restore this chat before switching workspaces.');
      const live = await tx.doc(LiveDoc, conv.id);
      if (live.run || activeDelegations(meta).length) {
        throw new RuntimeError(409, 'Finish or stop the current reply and all delegated tasks before switching workspaces.');
      }
      const backend = at(location);
      if (location !== 'none' && !backend) throw new RuntimeError(409, workspaceLocationLabels[location] + ' is unavailable. Check Settings → Workspace.');
      const result = resolveProject(backend, patch.project, checked);
      if (result.open !== undefined) return result;
      const from = workspaceName(previous, meta.project);
      bindProject(meta, location, backend, result.project);
      meta.workspaceRevision = revision + 1;
      meta.switchedSinceRun = true;
      delete meta.yoloScope;
      delete meta.routineWorkspace;
      await configure(tx, conv.id, grants(false, backend, location, (await tx.doc(AgentDoc, conv.id)).model?.provider));
      await tx.appendEntry(WorkspaceChange, conv.id, { data: { text: 'Workspace changed from ' + from + ' to ' + workspaceName(location, meta.project) + '.' } });
      return chatSummary(tx, conv.id, meta);
    }, context);
    // Do not hold a store transaction or block unrelated chats during a remote directory check.
    let result = await save();
    if ('open' in result) {
      await result.backend.openProject!(result.open);
      result = await save(result.backend);
      if ('open' in result) throw new RuntimeError(503, 'The development project could not be opened.');
    }
    return result;
  }
  async function patch(conv: Conversation, patch: ConversationPatch): Promise<ConversationSummary> {
    if (patch.expectedModel !== undefined && patch.model === undefined && patch.thinkingLevel === undefined) {
      throw new RuntimeError(400, 'Use expectedModel when changing model or thinking settings.');
    }
    if (patch.location !== undefined) return switchWorkspace(conv, patch.location, patch);
    // Archiving pauses the chat's routines. A chat without routines keeps no routines document.
    const pause = async (tx: Tx) => { if ((await tx.doc(Chat, conv.id)).archived) await routines.archive(tx, conv.id); };
    const scheduled = patch.archived === true && await hasRoutines(harness, conv.id);
    const { switched, row } = await conv.commit(async tx => {
      let modelChanged = false;
      const meta = await tx.doc(Chat, conv.id);
      checkWorkspaceRevision(meta, patch.workspaceRevision);
      if (patch.project !== undefined && patch.project !== meta.project) throw new RuntimeError(409, 'Start a new chat to select another project.');
      if (patch.title !== undefined) {
        meta.title = title(patch.title);
        delete meta.autoTitleTurns;
      }
      if (patch.archived !== undefined) meta.archived = patch.archived;
      if (patch.pinned && meta.pinnedAt === undefined) {
        const pins = await tx.doc(PinClock);
        pins.last = Math.max(Date.now(), pins.last + 1);
        meta.pinnedAt = pins.last;
      } else if (patch.pinned === false && meta.pinnedAt !== undefined) delete meta.pinnedAt;
      if (patch.model !== undefined || patch.thinkingLevel !== undefined || patch.yolo !== undefined) {
        if ((await tx.doc(LiveDoc, conv.id)).run) throw new RuntimeError(409, 'Wait for this run to finish before changing settings.');
        if (patch.model !== undefined || patch.thinkingLevel !== undefined) {
          const agent = await tx.doc(AgentDoc, conv.id);
          const current = selectedModel(agent, patch.expectedModel);
          const modelId = patch.model ?? current;
          modelChanged = modelId !== current;
          if (modelChanged) {
            if (activeDelegations(meta).length) throw new RuntimeError(409, 'Finish or cancel all delegated tasks before switching models.');
            // Pi can still retry a summary after the reply or a delegated task has finished.
            for (const chat of [conv.id, ...(meta.delegations ?? []).map(task => task.child)]) {
              if ((await tx.doc(LiveDoc, chat)).compactions?.length) {
                throw new RuntimeError(409, 'Wait for earlier messages to finish summarizing before switching models.');
              }
            }
          }
          const selection = modelSettings(modelId, patch.thinkingLevel, agent.thinkingLevel);
          if (modelChanged && requiresInteractiveSession(selection.model?.provider)) await routines.requirePaused(tx, conv.id);
          await configure(tx, conv.id, selection);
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
      // Capture this edit before a concurrent request can reverse it.
      return { switched: modelChanged, row: await chatSummary(tx, conv.id, meta) };
    }, context);
    if (switched || patch.title !== undefined || patch.archived) titles.cancel(conv.id);
    // A routine created while the chat was being archived is paused too.
    if (patch.archived && !scheduled && await hasRoutines(harness, conv.id)) await conv.commit(pause, context);
    return row;
  }

  let index: ReturnType<typeof createTranscriptIndex> | undefined;
  let searches = Promise.resolve();
  async function search(query: string, archived = false, signal?: AbortSignal) {
    if (closed) throw new RuntimeError(503, 'Pipal is shutting down.');
    query = query.trim();
    if (!query || query.length > searchQueryLimit) {
      throw new RuntimeError(400, `Enter a search query of 1 to ${searchQueryLimit} characters.`);
    }
    // Concurrent readers share the incremental index. Its update queue is separate
    // from input admission so a first-time backfill does not hold up a new message.
    const result = searches.then(async () => {
      signal?.throwIfAborted();
      index ??= createTranscriptIndex(harness);
      const hits = await index.search(query, archived, signal);
      // Load model and workspace details only for the ranked results.
      const results: ConversationSearchResult[] = [];
      for (const [id, hit] of hits) {
        const meta = await harness.snapshot(Chat, id, context);
        if (meta?.archived !== archived) continue;
        const agent = (await harness.snapshot(AgentDoc, id, context))!;
        results.push({ ...summary(id, meta, agent, workspaceStatus(meta)), ...(hit ?? { snippet: null }) });
      }
      signal?.throwIfAborted();
      return results;
    });
    searches = result.then(() => {}, () => {});
    if (!signal) return result;
    // Release canceled callers immediately. Keep rollback on the serialized queue.
    const aborted = Promise.withResolvers<never>();
    using _listener = addAbortListener(signal, () => aborted.reject(signal.reason));
    return await Promise.race([result, aborted.promise]);
  }

  // Serialize admissions, workspace decisions and deadline aborts. Steers share the active run's budget.
  let line: Promise<unknown> = Promise.resolve();
  function exclusive<T>(operation: () => Promise<T>) {
    const result = line.then(operation);
    line = result.catch(() => {});
    return result;
  }
  const titles = createAutoTitles(providers.generateTitle, () => !!closed);
  // All inputs in one chat share its deadline. A queued steer can outlive the
  // original submission, so keep the timer until the last receipt settles.
  type Send = { requestId: string; entry?: EntryId; onAnswer?: ReturnType<typeof titles.forInput> };
  const sending = createContextKey<Send>('pipal.send');
  type Budget = { inputs: Map<SubmissionId, Send['onAnswer']>; timer?: { at: number; cancel(): void } };
  const budgets = new Map<ConversationId, Budget>();
  // Admission also counts Pi-only conversations and queued writes, which have no Pipal deadline.
  const pending = new Map<SubmissionId, ConversationId>();
  let closed: Promise<void> | undefined;
  function beginRun(meta: Metadata, timeoutMs: number) {
    meta.deadline = clock.now() + timeoutMs;
    delete meta.timeLimit;
    delete meta.toolTime;
    delete meta.closeoutRun;
  }

  async function runOnToolTime<T>(api: ToolExecutionApi, ctx: Context, limitMs: number, operation: () => Promise<T>) {
    if (!Number.isSafeInteger(limitMs) || limitMs < 1 || limitMs > 3_600_000) throw new Error('Invalid workspace tool timeout.');
    const id = api.conversationId;
    await api.commit(async tx => {
      const meta = await tx.doc(Chat, id);
      const startedAt = clock.now();
      if (meta.deadline <= startedAt) throw new Error('The run deadline has passed.');
      meta.toolTime = { startedAt, limitMs };
    }, ctx);
    try {
      return await operation();
    } finally {
      if (!ctx.abortSignal?.aborted) {
        await api.commit(async tx => finishToolTime(await tx.doc(Chat, id), clock.now()), ctx);
        // The timer may now be due earlier. An expiry waits for this tool to stop, so let it run after this call.
        void exclusive(() => checkRunDeadline(id)).catch(() => { /* Store errors end the harness. */ });
      }
    }
  }

  // A send behind a retained Pi follow-up can itself be queued. Match Conversation.abort().
  function withdrawOnAbort(item: InboxItem) {
    return item.mode !== 'write' && item.onAbort !== 'keep';
  }

  // Other task aborts and scheduler faults can strand inputs. Capture candidates before
  // checking the owner so a concurrent Pi admission cannot add work to this cleanup.
  async function discardStrandedInputs(id: ConversationId) {
    const queued = (await harness.snapshot(InboxDoc, id, context))?.items.filter(withdrawOnAbort);
    if (!queued?.length) return;
    const run = (await harness.snapshot(LiveDoc, id, context))?.run;
    if (run && !(await harness.getTask(run.taskId, context))?.abortRequested) return;
    if (!await harness.snapshot(Chat, id, context)) return;
    for (const item of queued) await harness.abortSubmission(item.id, context, id);
  }

  // Read the current budget on every wake, including any time reserved for an active workspace operation.
  async function checkRunDeadline(conversationId: ConversationId, recovering = false) {
    const budget = budgets.get(conversationId);
    if (!budget || closed) return;
    const state = await harness.commit(async tx => {
      const meta = await tx.doc(Chat, conversationId);
      if (!meta.deadline) return; // A direct Pi input can predate the first Pipal run.
      // Project commands are replay-unsafe. Return unused time before checking the recovered deadline.
      if (recovering) finishToolTime(meta, clock.now());
      const deadline = meta.deadline + (meta.toolTime?.limitMs ?? 0) + (meta.delegationWait ? meta.delegationWait.until - meta.delegationWait.start : 0);
      const now = clock.now();
      // A provider may already have charged for an interrupted request. Let the user resume it.
      const interrupted = recovering && requiresInteractiveSession((await tx.doc(AgentDoc, conversationId)).model?.provider)
        && !!(await tx.doc(LiveDoc, conversationId)).generation;
      if (deadline > now && !interrupted) return deadline;
      // Pi can place a retained follow-up ahead of this admission. Only inputs still
      // in the run or subject to withdrawal in its inbox share this timeout.
      const live = await tx.doc(LiveDoc, conversationId);
      const queued: SubmissionId[] = [];
      const scheduled: SubmissionId[] = [];
      const { items } = await tx.doc(InboxDoc, conversationId);
      for (const item of items) {
        if (!withdrawOnAbort(item)) continue;
        queued.push(item.id);
        if (item.entry?.kind === RoutineMessage.kind) scheduled.push(item.id);
      }
      if (!live.run?.inputs.length && !queued.length) {
        // Pi settles the answer before afterRun. Stop that hook before it can
        // start a retained input without a timer. Leave the saved answer intact.
        if (live.run && items.some(item => item.mode !== 'write')) return { task: live.run.taskId, queued };
        return;
      }
      if (interrupted) return { task: live.run?.taskId, queued };
      // The decision arms the deadline again.
      if (await waitingForUser(tx, conversationId, live.tools)) return;
      // A committed partial can survive a crash. Only a live reply earns the single finishing window.
      if (!recovering && meta.replyGraceMs && deadline + meta.replyGraceMs > now
          && live.generation?.message?.content.some(block => block.type === 'text' && block.text.length > 0)) {
        meta.deadline += meta.replyGraceMs;
        delete meta.replyGraceMs;
        return meta.deadline;
      }
      meta.timeLimit = true;
      for (const id of live.run?.inputs ?? []) {
        if (!(await tx.submission(id))?.requestId?.startsWith('routine:')) continue;
        scheduled.push(id);
        break;
      }
      for (const id of scheduled) (await routineDeadline(tx, conversationId, id)).expired = true;
      return { task: live.run?.taskId, queued };
    }, context);
    if (state === undefined) return;
    if (typeof state === 'number') {
      if (budget.inputs.size) armDeadline(conversationId, state);
    } else if (recovering) {
      // abortTask leaves the inbox intact. Withdraw expired inputs before resuming Pi.
      for (const id of state.queued) await harness.abortSubmission(id, context);
      if (state.task !== undefined) await harness.abortTask(state.task, context);
    } else await (await harness.conversation(conversationId, context))?.abort(context);
  }
  function armDeadline(conversationId: ConversationId, at: number) {
    const budget = budgets.get(conversationId);
    if (!budget || closed || budget.timer?.at === at) return;
    budget.timer?.cancel();
    const cancel = clock.setTimer(() => exclusive(async () => {
      if (budget.timer?.cancel !== cancel || !budget.inputs.size) return;
      delete budget.timer;
      await checkRunDeadline(conversationId);
    }).catch(() => { /* Store errors end the harness. */ }), Math.max(1, at - clock.now()));
    budget.timer = { at, cancel };
  }
  function track(input: SubmissionRecord, source?: Context) {
    const { conversationId, id } = input;
    const unsettled = input.status === 'queued' || input.status === 'placed';
    if (unsettled) pending.set(id, conversationId);
    else pending.delete(id);
    if (input.type === 'write') return;
    const current = budgets.get(conversationId);
    if (unsettled) {
      // A send can place older follow-ups in the same commit. Only return its own message ID.
      const send = source?.value(sending);
      const own = send && send.requestId === input.requestId ? send : undefined;
      if (own) own.entry = input.entry;
      if (closed) return;
      const budget: Budget = current ?? { inputs: new Map() };
      if (budget.inputs.has(id)) {
        // A Pi write can place a retained input after its timer has fired.
        if (input.status !== 'placed' || budget.timer) return;
      } else {
        budget.inputs.set(id, own?.onAnswer);
        budgets.set(conversationId, budget);
      }
      // Check external admissions without creating a chat for a private Pi conversation.
      if (source && !send) void exclusive(async () => {
        if (closed || !budget.inputs.size) return;
        // Resume and Telegram can arm a new budget before this check runs. Retained inputs can carry an older timer.
        if (!current && budget.timer && budget.timer.at > clock.now()) return;
        if ((await harness.snapshot(Chat, conversationId, context))?.deadline) await checkRunDeadline(conversationId);
      });
    } else if (current) {
      const onAnswer = current.inputs.get(id);
      if (!current.inputs.delete(id)) return;
      if (!current.inputs.size) {
        current.timer?.cancel();
        budgets.delete(conversationId);
      }
      if (input.status === 'unanswered' && input.entry) void exclusive(() => discardStrandedInputs(conversationId));
      if (onAnswer && input.type === 'input' && input.status === 'done') {
        void Promise.resolve().then(() => onAnswer(input))
          .catch(() => { /* Best-effort work after settlement. */ });
      }
    }
  }
  function clearBudgets() {
    for (const budget of budgets.values()) budget.timer?.cancel();
    budgets.clear();
  }
  // Pi publishes the receipt with the admission's context before resolving its commit.
  // Never call Pi during publication. Queue deadline checks, cleanup and title work.
  harness.observeCommits({
    advance({ changes }, ctx) {
      for (const change of changes) {
        if (change.type === 'submission') track(change.value, ctx);
      }
    },
    end() { clearBudgets(); pending.clear(); }
  });
  // Unlike a temporary 409 (e.g. an archived chat), these requests cannot be replayed.
  function submissionConflict(message: string) {
    return new RuntimeError(409, message, 'submission_conflict');
  }

  async function previousSubmission(tx: Tx, conversationId: ConversationId, requestId: string, text: string, attachments: readonly AttachmentInput[]) {
    const prior = await tx.submissionByRequest(conversationId, requestId);
    if (!prior) return;
    if (prior.status === 'unanswered' && !prior.entry) throw submissionConflict('This queued message was cancelled. Send it again to retry.');
    const item = prior.status === 'queued' ? (await tx.doc(InboxDoc, conversationId)).items.find(item => item.id === prior.id) : undefined;
    const queued = item?.mode === 'write' ? undefined : item;
    const placed = prior.entry && await tx.entry(prior.entry);
    const entry = queued?.entry ?? placed;
    const message = placed?.model?.[0];
    const content = queued?.content ?? (message?.role === 'user' ? message.content : undefined);
    const sameInput = isAttachmentInput(entry)
      ? entry.data.text === text && sameAttachments(entry.data.attachments, attachments)
      : isQuestionAnswer(entry) ? !attachments.length && Array.isArray(content) && content[1]?.type === 'text' && content[1].text === text
      : !attachments.length && content === text;
    if (!sameInput) throw submissionConflict('Request ID was already used for another message.');
    return prior;
  }
  function submissionModel(agent: AgentState, expected?: string) {
    const model = getModel(selectedModel(agent, expected));
    if (!expected && requiresInteractiveSession(model.provider)) {
      throw submissionConflict('Confirm OpenCode Go in a user-started chat. Choose another model for automated requests.');
    }
    return model;
  }
  // Both manual and scheduled inputs use this admission transaction and the host's exclusive line.
  async function admission(tx: Tx, conv: ConversationHandle, expectedModel?: string) {
    const meta = await tx.doc(Chat, conv.id);
    if (meta.archived) throw new RuntimeError(409, 'Restore this conversation before sending.');
    const live = await tx.doc(LiveDoc, conv.id);
    if (live.run) throw new AdmissionBusy(409, 'This conversation is already running.', live.run.taskId);
    // A new send can race cleanup after a scheduler fault or an external task abort.
    if ((await tx.doc(InboxDoc, conv.id)).items.some(withdrawOnAbort)) {
      throw new AdmissionBusy(409, 'This response is still stopping. Try again.');
    }
    const agent = await tx.doc(AgentDoc, conv.id);
    const model = submissionModel(agent, expectedModel);
    // Other Pi conversations can have earlier commits still awaiting publication.
    await tx.waitForPriorCommits();
    if (pending.size >= maxConcurrentRuns) {
      // Delegated tasks have a separate bounded pool. Waiting parents and approval waits hold no run slot.
      let roots = 0;
      for (const id of new Set(pending.values())) {
        if ((await tx.conversation(id))?.owner) continue;
        // Stop can leave follow-ups and writes queued until the next input starts a run.
        const { run, tools } = await tx.doc(LiveDoc, id);
        if (!run || awaitingApproval(tools) || tools?.some(tool => tool.name === 'wait_delegate' && tool.status === 'sleeping')) continue;
        if (++roots >= maxConcurrentRuns) throw new AdmissionBusy(429, 'The concurrent run limit has been reached.');
      }
    }
    async function place(draft: Omit<InputSubmissionDraft, 'type' | 'whenBusy'>, pin?: WorkspacePin, allowQuestions = false) {
      const resume = draft.entry?.kind === ResumeMessage.kind;
      const continued = (resume || isQuestionAnswer(draft.entry)) && meta.interactive;
      const manual = !resume && !!draft.requestId && !draft.requestId.startsWith('routine:') && !pin;
      if (resume && !continued && requiresInteractiveSession(model.provider)) {
        throw new RuntimeError(409, 'Choose another model to resume a scheduled prompt.');
      }
      // Admission clears the failure, which can include guidance placed just before Stop.
      const first = live.runFailure?.inputs[0] ?? (continued && continued.questionRun);
      if (continued && live.runFailure) rememberInputs(continued, live.runFailure.inputs);
      const id = await conv.admit(tx, { type: 'input', whenBusy: 'reject', ...draft });
      if (continued) {
        continued.continuationId = id;
        if (!resume) continued.inputs = [...continued.inputs.slice(-3), id];
        delete continued.asked;
        if (!resume || (first && continued.questionInputs?.includes(first))) continued.questionInputs = [id];
        else delete continued.questionInputs;
      } else if (!manual) meta.interactive = false;
      else {
        meta.interactive = { inputs: [id], ...(allowQuestions === true && questionsEnabled && { questionInputs: [id] }) };
        if (isAttachmentInput(draft.entry) && draft.entry.data.attachments.length) {
          meta.interactive.attachment = attachmentInstruction(id, draft.entry.data);
        }
      }
      // Reapply current grants, including revocations. Pi records no change for equal values.
      if (pin) meta.routineWorkspace = { ...pin };
      else delete meta.routineWorkspace;
      delete meta.switchedSinceRun;
      const execution = executionWorkspace(meta);
      // A custom tool can reuse a built-in name after the extension is disabled.
      if (!routinesEnabled) revealControls(agent, routines.controls);
      if (!delegationEnabled) revealControls(agent, workerControls);
      const access = grants(false, boundWorkspace(execution), execution.location, model.provider);
      if (questionsEnabled && meta.interactive && meta.interactive.questionInputs) access.extensions.push(questions);
      await configure(tx, conv.id, access);
      delete meta.delegationWait;
      beginRun(meta, runTimeoutMs);
      meta.replyGraceMs = Math.min(runTimeoutMs, 90_000);
      return id;
    }
    return { model, meta, agent, live, place };
  }
  function prepareRoutineAdmission(conv: ConversationHandle): AdmitRoutine | null {
    if (closed) return null;
    return async (tx, item, scheduledAt) => {
      const { place, meta } = await admission(tx, conv);
      const pin = item.workspace;
      // An unpinned standalone routine must never inherit a later workspace or its approvals.
      if (pin ? pin.location !== 'none' && !boundWorkspace(pin) : meta.location !== undefined) {
        throw new RuntimeError(409, 'The original routine workspace is unavailable.');
      }
      const previousWorkspace = pin?.workspaceRevision === meta.workspaceRevision ? undefined : pin;
      return place({ content: item.prompt,
        requestId: `routine:${item.id}:${scheduledAt}`,
        entry: { kind: RoutineMessage.kind, data: { routineId: item.id, name: item.name, scheduledAt,
          ...(previousWorkspace?.location && { workspaceName: workspaceName(previousWorkspace.location, previousWorkspace.project) }) } }
      }, previousWorkspace);
    };
  }
  async function latestEntry(tx: Tx, conversationId: ConversationId, minEntryId?: EntryId) {
    // A background summary can finish after a reply and append its own entry.
    const query = { conversationId, minEntryId };
    let page = await tx.scanEntries(query, 1);
    while (page.next && CompactionEntry.is(page.items[0])) page = await tx.scanEntries(query, 1, page.next);
    return page.items[0];
  }
  async function lastAttempt(tx: Tx, id: ConversationId, meta: Metadata, live: LiveState) {
    const failure = live.runFailure;
    let last: EntryRecord | undefined;
    if ((!failure && !meta.closeoutRun) || failure?.reason === 'aborted' || failure?.reason === 'model_error') {
      last = await latestEntry(tx, id, failure?.first);
    }
    return resumableTask(meta, live, last);
  }
  async function submit(target: string | ConversationInput, text: string, requestId: string, options: SubmitOptions = {}) {
    if (requestId.startsWith('question:')) throw new RuntimeError(400, 'Reserved question request ID.');
    return dispatch(target, text, requestId, options);
  }
  async function answer(id: string, reply: QuestionReply, options: Pick<SubmitOptions, 'expectedModel' | 'workspaceRevision' | 'timezone'> = {}) {
    const response = questionReply(reply);
    const { expectedModel, workspaceRevision, timezone } = options;
    return dispatch(id, response.content, response.requestId, { expectedModel, workspaceRevision, timezone, allowQuestions: true }, response);
  }
  async function dispatch(target: string | ConversationInput, text: string, requestId: string, options: SubmitOptions, reply?: ReturnType<typeof questionReply>) {
    const { attachments = [], prepare, timezone, workspaceRevision, steerId } = options;
    validateRequestId(requestId);
    const zone = timezone === undefined ? undefined : validateTimezone(timezone.trim());
    const attachmentIds = attachments.filter(item => typeof item === 'string');
    if (attachmentIds.length > attachmentCount || (attachmentIds.length > 1 && new Set(attachmentIds).size !== attachmentIds.length)) {
      throw new RuntimeError(400, 'Attach up to four distinct images or PDFs per message.');
    }
    const userText = formatMessageText(text, attachments);
    if ((!userText.trim() && !attachmentIds.length) || userText.length > messageLimit || !requestId.length || requestId.length > 128) {
      throw new RuntimeError(400, 'Supply a message up to 32768 characters and a request ID up to 128 characters.');
    }
    if (requestId.startsWith('routine:')) throw new RuntimeError(400, 'Request IDs that start with routine: belong to scheduled prompts.');
    if (requestId.startsWith('resume:')) throw new RuntimeError(400, 'Request IDs that start with resume: belong to resumed responses.');
    if (steerId !== undefined && attachments.length) throw new RuntimeError(400, 'Steering accepts text only.');
    // The first send uses one UUID in two independent receipt scopes. Require explicit
    // settings so a creation retry cannot inherit a later model or permission change.
    if (typeof target !== 'string' && (!target.model || target.thinkingLevel === undefined || target.yolo === undefined)) {
      throw new RuntimeError(400, 'Select a model, thinking level and approval mode for the first message.');
    }
    const chat = typeof target === 'string' ? target : await createConversation(target, requestId);
    const snapshot = typeof chat === 'string' ? undefined : await currentSnapshot(chat);
    let files: readonly PreparedAttachment[] = [];
    let expectedModel = options.expectedModel ?? (typeof target === 'string' ? undefined : target.model);
    async function admit() {
      if (closed) throw new RuntimeError(503, 'Pipal is shutting down.');
      const conv = typeof chat === 'string' ? await writable(chat) : chat;
      const send: Send = { requestId };
      const result = await conv.commit(async tx => {
        const prior = await previousSubmission(tx, conv.id, requestId, text, attachments);
        if (prior) return { id: prior.id, entry: prior.entry, fresh: false };

        if (steerId !== undefined) {
          const meta = await tx.doc(Chat, conv.id);
          checkWorkspaceRevision(meta, workspaceRevision);
          const { run } = await tx.doc(LiveDoc, conv.id);
          if (meta.archived) throw new RuntimeError(409, 'Restore this conversation before sending.');
          if (!meta.interactive || !run?.inputs[0] || String(run.inputs[0]) !== steerId || (await tx.task(run.taskId))?.abortRequested) {
            throw submissionConflict('This response has ended or changed. Check the chat before sending again.');
          }
          const model = submissionModel(await tx.doc(AgentDoc, conv.id), expectedModel);
          const id = await conv.admit(tx, { type: 'input', content: text, requestId, whenBusy: 'steer', whenIdle: 'reject' });
          const inputs = meta.interactive.questionInputs;
          if (questionsEnabled && options.allowQuestions === true) {
            if (!inputs) {
              const access = grants(false, boundWorkspace(meta), meta.location, model.provider);
              await configure(tx, conv.id, { extensions: [...access.extensions, questions] });
            }
            const { items } = await tx.doc(InboxDoc, conv.id);
            meta.interactive.questionInputs = [...(inputs ?? []).filter(n => n === run.inputs[0] || items.some(item => item.id === n)), id];
          }
          return { id, fresh: true };
        }

        const { model, meta, agent, live, place } = await admission(tx, conv, expectedModel);
        checkWorkspaceRevision(meta, typeof target === 'string' ? workspaceRevision : 0);
        if (typeof target !== 'string') {
          // A lost create reply may resolve to a chat another tab has already changed.
          const row = summary(conv.id, meta, agent, workspaceStatus(meta));
          if (meta.interactive !== undefined || row.workspaceUnavailable || target.model !== row.model
            || target.thinkingLevel !== row.thinkingLevel || target.yolo !== !!row.yolo) {
            throw submissionConflict('The chat changed. Review it before sending again.');
          }
        }
        const previous = questionsEnabled && !meta.switchedSinceRun && !live.runFailure && !meta.closeoutRun && meta.interactive;
        if (reply && !previous) {
          throw submissionConflict('This question is no longer active. Send a new message instead.');
        }
        const typed = !reply && !attachments.length && options.allowQuestions && previous && previous.asked
          && questionsFrom(await latestEntry(tx, conv.id));
        const response = reply ? reply.resolve(await latestEntry(tx, conv.id)) : typed ? questionResponse(typed, text) : undefined;
        const supportsImages = model.input.includes('image');
        if (attachmentIds.length && !files.length) {
          if (!prepare) throw new RuntimeError(400, 'Uploads are unavailable.');
          return { model: selectedModel(agent), prepare: () => prepare(attachmentIds, supportsImages) };
        }
        if (!supportsImages && files.some(file => file.parts.some(part => part.type === 'image'))) {
          throw new RuntimeError(400, 'Select a model that supports images to send this attachment.');
        }
        const message = attachments.length ? attachmentMessage(text, attachments, files) : undefined;
        // A typed follow-up can refer to the same visible text as Resume, with its own instructions.
        const partial = meta.interactive && live.runFailure ? (await lastAttempt(tx, conv.id, meta, live))?.partial : undefined;
        const content = response ? questionInput(model, response.context, text) : followUpInput(partial, message?.prompt ?? text);
        // Persist the original prompt separately whenever there is model-only context.
        const entry = response?.entry ?? (content !== text
          ? { kind: AttachmentMessage.kind, data: { text, attachments: message?.attachments ?? [] } } : undefined);
        // Only a fresh accepted message updates the default. Replays and rejected sends
        // must not change the timezone of another request or create a duplicate message.
        if (zone) meta.timezone = zone;
        const prompt = response && meta.interactive ? meta.interactive.titlePrompt ?? meta.title : text;
        const id = await place({ content, entry, requestId }, undefined, options.allowQuestions);
        send.onAnswer = titles.forInput(conv, model, meta, prompt);
        return { id, fresh: true, deadline: meta.deadline };
      }, withContextValue(sending, send, context));
      if (!result.fresh) return result;
      if (result.deadline !== undefined && result.deadline > clock.now()) armDeadline(conv.id, result.deadline);
      else if (steerId === undefined || !budgets.get(conv.id)?.timer) await checkRunDeadline(conv.id);
      return { ...result, entry: send.entry };
    }
    for (;;) {
      const result = await exclusive(admit);
      if (result.id !== undefined) {
        // A steer can acquire an entry later. Keep its original receipt stable across retries.
        return { id: String(result.id), requestId, ...(snapshot && { snapshot }), ...(steerId === undefined && result.entry && { messageId: result.entry + '.0' }) };
      }
      // PDF extraction and rendering run outside the store transaction and the workspace admission lock.
      // Pin the first admission even for clients that omit expectedModel.
      expectedModel = result.model;
      files = await result.prepare();
      if (files.length !== attachmentIds.length || files.some((file, i) => file.id !== attachmentIds[i])) {
        throw new Error('Prepared uploads differ from the originals.');
      }
    }
  }
  async function resume(id: string, runId: string, expectedModel?: string) {
    validateRunId(runId);
    const requestId = 'resume:' + runId;
    return exclusive(async () => {
      if (closed) throw new RuntimeError(503, 'Pipal is shutting down.');
      const conv = await writable(id);
      const result = await conv.commit(async tx => {
        const prior = await tx.submissionByRequest(conv.id, requestId);
        if (prior) return { id: prior.id, fresh: false };
        const { meta, live, place } = await admission(tx, conv, expectedModel);
        const attempt = await lastAttempt(tx, conv.id, meta, live);
        if (!attempt || attempt.taskId !== Number(runId)) {
          throw new RuntimeError(409, 'This response is no longer available to resume.');
        }
        const content = followUpInput(attempt.partial);
        const receipt = await place({ requestId, content, entry: { kind: ResumeMessage.kind } }, meta.routineWorkspace);
        return { id: receipt, fresh: true };
      }, context);
      if (result.fresh) await checkRunDeadline(conv.id);
      return { id: String(result.id), requestId };
    });
  }
  let unsubscribeLocations: (() => void) | undefined;
  function close() {
    if (closed) return closed;
    clearBudgets();
    closed = Promise.all([line, searches, changingLocations]).then(() => harness.close(context))
      .finally(unsubscribeLocations).finally(() => index?.close()).finally(() => providers.close()).finally(release);
    return closed;
  }
  async function interruptLocations(disabled: readonly WorkspaceLocation[], tasks?: readonly TaskInspection[]) {
    if (!disabled.length) return;
    // Include independent delegates, but never create a Pipal chat for an extension's private conversation.
    tasks ??= (await harness.inspect(context)).tasks;
    const chats = new Set(tasks.map(task => task.record.conversationId));
    for (const id of chats) if (!await harness.snapshot(Chat, id, context)) chats.delete(id);
    if (!chats.size) return;
    const runs = await harness.commit(async tx => {
      const result: [ConversationId, TaskId][] = [];
      for (const id of chats) {
        const meta = await tx.doc(Chat, id);
        const { location } = executionWorkspace(meta);
        if (!location || location === 'none' || !disabled.includes(location)) continue;
        for (const task of meta.delegations ?? []) if (task.status === 'running') task.stopping = true;
        const live = await tx.doc(LiveDoc, id);
        const hasWork = live.tools?.some(slot => slot.status !== 'done' && (
          approvalDetails(slot.details) || workspaceToolGranted(slot.name) ||
          workers.extension.tools?.some(tool => tool.name === slot.name)
        ));
        if (live.run && (hasWork || (await tx.conversation(id))?.owner)) result.push([id, live.run.taskId]);
      }
      return result;
    }, context);
    // Mark these specific runs durably before a subsequent enable can restore access.
    for (const [id, task] of runs) await harness.abortRun(id, task, context);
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
    unsubscribeLocations = locations?.subscribe?.(notifyLocations);
    await exclusive(async () => {
      const { tasks, submissions } = await harness.inspect(context);
      const queued = new Set<ConversationId>();
      for (const input of submissions) {
        track(input);
        if (input.type === 'input' && input.status === 'queued') queued.add(input.conversationId);
      }
      if (locations) {
        // A restart may have interrupted a save after persistence but before cancelling parked calls.
        const preferences = locations.settings();
        await interruptLocations(workspaceLocations.filter(id => !preferences.enabled.includes(id)), tasks);
      }
      await routines.recover(harness, tasks, restartLimit);
      // A Pi extension can own conversations outside Pipal. Open only existing chat documents.
      // Abort overdue tasks before resuming the scheduler.
      for (const id of budgets.keys()) {
        if (!await harness.snapshot(Chat, id, context)) { budgets.delete(id); continue; }
        if (queued.has(id)) await discardStrandedInputs(id);
        await checkRunDeadline(id, true);
      }
      harness.resume();
    });
  } catch (error) {
    await close(); throw error;
  }
  async function history(id: string, before: number, { from, around }: { from?: number; around?: number } = {}) {
    if (!Number.isSafeInteger(before) || before < 1) throw new RuntimeError(400, 'Invalid history cursor.');
    const start = from ?? around;
    if ((from !== undefined && around !== undefined) ||
      (start !== undefined && (!Number.isSafeInteger(start) || start < 1 || start > before))) {
      throw new RuntimeError(400, 'Invalid history range.');
    }
    const conv = await find(id);
    // Around a link, read both sides of the target without walking the intervening entries.
    let remaining = transcriptPageSize;
    const page: ChatMessage[] = [];
    let older: EntryId | undefined, next: EntryId | undefined;
    if (from === undefined) {
      const limit = around === undefined || around === before ? transcriptPageSize : transcriptPageSize / 2;
      const { items } = await conv.entries({ maxEntryId: (around ?? before) as EntryId }, limit + 1, undefined, context);
      const earlier = items.slice(0, limit);
      page.push(...messages(earlier.reverse()));
      remaining -= earlier.length;
      older = items[limit]?.id;
    }
    const forward = from ?? (around === undefined ? undefined : around + 1);
    if (forward !== undefined && forward <= before) {
      const { items } = await conv.entries({ minEntryId: forward as EntryId, maxEntryId: before as EntryId, order: 'ascending' },
        remaining + 1, undefined, context);
      page.push(...messages(items.slice(0, remaining)));
      next = items[remaining]?.id;
    }
    return { messages: page, before: older, next: start === undefined ? undefined : next ?? null };
  }
  let dmChat: Promise<Conversation> | undefined;
  return {
    get models() { return providers.catalog(); }, chatgpt: providers.chatgpt, goUsage: providers.goUsage,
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
        const id = await direct.receive(conv, { destination, messageId, text }, async tx => {
          const { place } = await admission(tx, conv);
          return place({ content: text });
        });
        if (id) await checkRunDeadline(conv.id);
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
    async cancelDelegation(parentId: string, childId: string, assignmentId: string) {
      await workers.cancel(await writable(parentId), childId, assignmentId, context);
    },
    routines: { list: async (id: string) => routineLists.list((await find(id)).id), listAll: routineLists.listAll,
      create: routines.create, edit: routines.edit, setPaused: routines.setPaused, remove: routines.remove },
    list, waitingForApproval, search, submit, answer, resume, history, watch, close, closed: harness.closed,
    async configure(id: string, changes: ConversationPatch) {
      const conv = await writable(id);
      await patch(conv, changes);
      return currentSnapshot(conv);
    },
    // Sidebar actions need no transcript window, attachments or model context.
    async configureSummary(id: string, changes: ConversationPatch) { return patch(await writable(id), changes); },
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
    async sessionInfo(id: string, signal?: AbortSignal) {
      return readSessionInfo(await find(id), signal);
    },
    /** Decide the request that `task` waits on, only while it sleeps on `park`, the park of the request the user saw. */
    async approveWorkspace(id: string, task: string, allow: boolean, park: number) {
      const conv = await find(id);
      const taskId = Number(task) as TaskId;
      if (!/^[1-9][0-9]*$/.test(task) || !Number.isSafeInteger(taskId)) throw new RuntimeError(404, 'Workspace approval not found.');
      await exclusive(async () => {
        const result = await conv.commit(async tx => {
          const slot = (await tx.doc(LiveDoc, conv.id)).tools?.find(item => item.taskId === taskId && item.status === 'sleeping');
          const request = slot && approvalDetails(slot.details);
          const record = request && await tx.task(taskId);
          if (!record || record.abortRequested || record.conversationId !== conv.id || record.state.status !== 'sleeping') return;
          if ((await delegationParent(tx, conv.id))?.stopping) return;
          // The call sleeps on the workspace it asked under, which may be a previous one.
          const key = record.state.signals?.find(item => item.signal === WorkspaceDecision.name)?.key;
          if (key === undefined) return;
          // The call may have asked again since the user saw the request, for example after an approval under an earlier workspace.
          if (request.park !== park || key !== approvalKey(request.workspaceScope, park)) return 'changed';
          if (await tx.signal(taskId, WorkspaceDecision, key, { allow }) !== 'delivered') return;
          const now = clock.now();
          (await tx.doc(Chat, conv.id)).deadline += Math.max(0, now - (request.requestedAt ?? record.startedAt ?? now));
          return true;
        }, context);
        if (result === 'changed') throw new RuntimeError(409, 'This workspace request changed. Review the current request.');
        if (!result) throw new RuntimeError(409, 'This workspace action is no longer awaiting approval.');
        await checkRunDeadline(conv.id);
      });
    },
    async removeSteer(id: string, submissionId: string) {
      const conv = await writable(id);
      const inbox = await harness.snapshot(InboxDoc, conv.id, context);
      const steer = inbox?.items.find(item => item.mode === 'steer' && String(item.id) === submissionId);
      // Pi checks again at withdrawal in case the model has already picked it up.
      if (!steer || await harness.abortSubmission(steer.id, context, conv.id) !== 'aborted') {
        throw new RuntimeError(409, 'This message is no longer queued.');
      }
    },
    async stop(id: string, runId?: string) {
      const conv = await writable(id);
      if (runId === undefined) return conv.abort(context);
      validateRunId(runId);
      // Check ownership and withdraw the inbox in the abort commit, before a Pi write can start another run.
      const task = Number(runId) as TaskId;
      if (await harness.abortRun(conv.id, task, context) === 'marked') await harness.waitForTask(task, context);
    }
  };
}
export type PipalRuntime = Awaited<ReturnType<typeof createRuntime>>;
