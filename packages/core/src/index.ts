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
  AttachmentInfo, ChatMessage, RoutineInput, ConversationInput, ConversationPatch, ConversationSnapshot, ConversationSummary, Profile, TextFile, ThinkingLevel,
  WorkspaceApprovalRequest, WorkspaceChoice, WorkspaceLocation, WorkspacePreferences, WorkspaceSettings
} from './contracts.ts';
import { defaultDevelopmentProject, developmentProjectName, formatMessageText, messageLimit, searchQueryLimit, workspaceLocationLabels, workspaceLocations } from './contracts.ts';
import { createWorkers } from './workers.ts';
import { createDelegateExtension } from './delegate.ts';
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
import { createRoutines, hasRoutines, listRoutines, listWorkspaceRoutines } from './routines.ts';
import { wallClockTimer } from './routine-schedule.ts';

export { RuntimeError } from './errors.ts';
export { NoEligibleModels } from './models.ts';
export { nextOccurrence } from './routine-schedule.ts';
export type * from './contracts.ts';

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
const defaultProfile: Profile = {
  id: 'chat', name: 'Chat', instructions: 'You are a helpful general-purpose assistant.', extensions: []
};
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
  legacy?: 'docker';
  readonly legacyDockerScope?: string;
}
export interface RuntimeOptions extends ModelRegistryOptions {
  profiles?: readonly Profile[];
  extensions?: readonly Extension[];
  delegationEnabled?: boolean;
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

function delegationInstructions(instructions: string, delegates: readonly string[]) {
  return `${instructions}\n\nYou can delegate a self-contained task to these specialist profiles: ${delegates.join(', ')}. Give the specialist the relevant context and use its answer in your response.`;
}

function validateRequestId(requestId: string | undefined) {
  if (requestId !== undefined && (requestId.includes('\0') || !requestId.isWellFormed())) {
    throw new RuntimeError(400, 'Request IDs must be well-formed Unicode without NUL characters.');
  }
}

/** Acquire exclusive ownership before loading host modules or opening any store. */
export async function createRuntime(options: RuntimeOptions,
  initialize?: () => Promise<Pick<RuntimeOptions, 'profiles' | 'extensions' | 'workspaceApproval'>>) {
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
    delegationEnabled = true,
    maxTurns = 20, maxConcurrentRuns = 2, workerMaxTurns = 100, workerTimeoutMs = 1_200_000, runTimeoutMs = 120_000, clock = systemClock
  } = options;
  const extensions = [...options.extensions ?? []];
  // Resolve capabilities once, after host modules have loaded. The readers share a tool name.
  const enabled = [...new Set([
    ...extensions.map(extension => extension.name), ...(options.hostedSearchEnabled ? ['pipal.web-search'] : [])
  ])].filter((name, _, names) => name !== 'pipal.delegate'
    && !(name === 'pipal.project-read' && names.includes('pipal.coding')));
  const profiles = (options.profiles ?? [defaultProfile]).map(profile => profile.allEnabledExtensions
    ? { ...profile, extensions: enabled } : profile);
  const profilesById = new Map(profiles.map(profile => [profile.id, profile]));
  const unifiedProfile = profilesById.get('chat')?.allEnabledExtensions ? profilesById.get('chat') : undefined;
  const retiredProfiles = new Set(['developer', 'sysadmin', 'reviewer', 'editor', 'planner']);
  if (options.hostedSearchEnabled) extensions.push(createHostedSearchExtension(profilesById));
  const workspace = options.workspaceApproval;
  const locations = workspace?.locations;
  function workspaceGranted(profile?: Profile) {
    return !!workspace && !!profile?.extensions.some(name => workspace.extensions.includes(name));
  }
  function workspaceAvailable(profile?: Profile) {
    return workspaceGranted(profile) || !!(delegationEnabled && profile?.delegates?.some(id => workspaceGranted(profilesById.get(id))));
  }
  function locationOf(meta: Metadata): WorkspaceChoice | undefined {
    if (!locations) return meta.location;
    // Only the SSH backend wrote named projects before locations were introduced.
    return meta.location ?? (meta.project ? 'ssh' : locations.legacy ?? 'none');
  }
  function at(location?: WorkspaceChoice) {
    if (location === 'none') return;
    if (!locations) return workspace;
    return location ? locations.binding(location) : undefined;
  }
  // A pre-upgrade Docker chat can have its original volume identity in the YOLO grant or the migration record.
  function pinnedScope(meta: Metadata, location: WorkspaceChoice | undefined) {
    return meta.projectScope ?? (location === 'docker' ? meta.yoloScope ?? locations?.legacyDockerScope : undefined);
  }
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
    if (backend && workspaceAvailable(profilesById.get(meta.profile))) return meta.projectScope ?? backend.scope;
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
  const turnBudget = createTurnContext(() => harness, profilesById);
  registry.install(turnBudget);
  // A stored call can wake after the host configuration changes. Keep its definition
  // available for recovery and check the current grant at each execution.
  async function authorizeDelegate(tx: Tx, parentId: ConversationId, target: string, taskId?: TaskId) {
    const meta = await tx.doc(Chat, parentId);
    const caller = profilesById.get(meta.profile);
    // Finish the child already owned by a pre-upgrade invocation. No new routing
    // is allowed: the unified profile never receives the delegate tool.
    if (unifiedProfile && caller === unifiedProfile && taskId !== undefined
      && retiredProfiles.has(target) && !profilesById.has(target)
      && (await tx.scanConversations({ ownerTaskId: taskId }, 1)).items.length) return;
    if (!delegationEnabled || !caller?.delegates?.includes(target) || (await tx.conversation(parentId))?.owner) {
      throw new Error('This profile does not permit delegation to that specialist.');
    }
  }
  async function prepareChild(tx: Tx, parentId: ConversationId, childId: ConversationId, target: string, task: string) {
    const profile = getProfile(target);
    const parent = await tx.doc(Chat, parentId);
    const parentModel = (await tx.doc(AgentDoc, parentId)).model;
    const model = profile.model ?? (parentModel && `${parentModel.provider}/${parentModel.modelId}`);
    const location = locationOf(parent);
    await configure(tx, childId, settings(profile, { model }, true, boundWorkspace(parent), location));
    const child = await tx.doc(Chat, childId);
    child.profile = profile.id;
    child.title = task.trim().slice(0, 160);
    child.createdAt = Date.now();
    if (location) child.location = location;
    if (parent.project) child.project = parent.project;
    const inheritedScope = pinnedScope(parent, location);
    if (inheritedScope) child.projectScope = inheritedScope;
    const scope = projectScope(parent);
    if (scope && parent.yoloScope === scope && workspaceGranted(profile)) child.yoloScope = scope;
  }
  const delegate = createDelegateExtension(authorizeDelegate, prepareChild);
  async function authorizeWorker(tx: Tx, parentId: ConversationId, target: string) {
    const parent = await tx.doc(Chat, parentId);
    if (unifiedProfile && retiredProfiles.has(target) && !profilesById.has(target)) target = unifiedProfile.id;
    const continuing = unifiedProfile && parent.worker?.status === 'running' && parent.worker.profile === target;
    if ((!delegationEnabled && !continuing) || !boundWorkspace(parent)?.projects || !projectScope(parent) || !workspaceGranted(profilesById.get(target))
      || (await tx.conversation(parentId))?.owner) throw new Error('This chat cannot start that development worker.');
    if (target !== parent.profile) await authorizeDelegate(tx, parentId, target);
    return parent;
  }
  const workers = createWorkers({
    maxWorkers: maxConcurrentRuns, now: clock.now,
    authorize: async (tx, id, target) => { await authorizeWorker(tx, id, target); },
    async prepare(tx, parent, child, target, task) {
      await prepareChild(tx, parent, child, target, task);
      (await tx.doc(Chat, child)).independentWorker = true;
      await configure(tx, child, { maxTurns: Math.min(workerMaxTurns, getProfile(target).maxTurns ?? workerMaxTurns) });
    },
    conversation: id => harness.conversation(id, context),
    arm, async beginBudget(tx, id) {
      const meta = await tx.doc(Chat, id);
      meta.deadline = clock.now() + workerTimeoutMs;
      delete meta.timeLimit; delete meta.toolTime;
    },
    finishWait: id => exclusive(async () => {
      const inputs = (await harness.snapshot(LiveDoc, id, context))?.run?.inputs ?? [];
      await checkRunDeadline(id, inputs);
    })
  });
  registry.install(workers);
  registry.install(delegate);
  const routines = createRoutines({
    conversation: id => harness.conversation(id, context), writable, exclusive, prepare: prepareRoutineAdmission, armDeadline: arm
  });
  registry.install(routines.extension);
  // Pi calls execute again on a parked wake or a replay-safe recovery, without
  // rerunning beforeTool. Check the current allowlist at that same execution boundary.
  for (const extension of extensions) {
    if (extension.name === routines.extension.name || extension.name === workers.name || extension.name === turnBudget.name) throw new Error(extension.name + ' is reserved by the runtime.');
    const scope = workspace?.extensions.includes(extension.name) ? workspace.scope : undefined;
    registry.install({
      ...extension,
      tools: extension.tools?.map(tool => ({
        ...tool,
        ...(scope !== undefined && tool.name !== 'read' && { callers: tool.callers?.filter(caller => caller === 'model') ?? ['model'] as const }),
        async execute(args, api, ctx) {
          // Every workspace action but read waits for the user. A woken call reads the decision sent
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
          const profile = meta && profilesById.get(meta.profile);
          if (!profile?.extensions.includes(extension.name)) {
            console.warn(JSON.stringify({ event: 'tool_denied', conversation: api.conversationId, tool: tool.name }));
            throw new Error('This profile does not permit the requested tool.');
          }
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
          if (meta?.independentWorker && bound) {
            autoScope = await api.commit(async tx => {
              const owner = (await tx.conversation(api.conversationId))?.owner;
              if (!owner) throw new Error('Worker owner is unavailable.');
              const parent = await authorizeWorker(tx, owner.conversationId, meta.profile);
              return parent.yoloScope;
            }, ctx);
          }
          const gate = tool.name === 'read' ? undefined : bound;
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
  function getProfile(id?: string) {
    const profile = id === undefined ? profiles[0] : profilesById.get(id);
    if (!profile) throw new RuntimeError(400, 'Select a configured profile.');
    return profile;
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
  function grants(profile: Profile, isChild: boolean, backend?: WorkspaceBinding, location?: WorkspaceChoice) {
    const selected = profile.extensions.filter(name =>
      (!locations && location !== 'none') || backend || !workspace?.extensions.includes(name)).map(name => {
      const ext = extensions.find(e => e.name === name);
      if (!ext) throw new Error(`Profile ${profile.id} requires a disabled extension: ${name}`);
      return ext;
    });
    let instructions = profile.instructions;
    if (!isChild && delegationEnabled && profile.delegates?.length) {
      selected.push(delegate);
      instructions = delegationInstructions(instructions, profile.delegates);
    }
    if (backend && location && location !== 'none' && workspaceGranted(profile)) {
      instructions += '\n\nThis chat uses ' + workspaceLocationLabels[location] + '. '
        + (location === 'docker' ? 'Bash runs offline in /workspace, backed by a Docker volume.'
          : 'Run commands in the selected persistent project. The account can download dependencies and run detached services.');
    }
    if (!isChild && delegationEnabled && backend?.projects && workspaceAvailable(profile)) {
      selected.push(workers);
      const targets = [...new Set([profile.id, ...profile.delegates ?? []])].filter(id => workspaceGranted(profilesById.get(id)));
      instructions += '\n\nRun short setup and verification commands directly when you have the tools. For longer independent work, start_worker can use these profiles: '
        + targets.join(', ') + '. Give the worker a complete assignment, including the checks it should run. Use wait_worker to collect the result. A timed wait leaves the worker running.';
    }
    const names = backend?.toolNames;
    const unsupported = names && selected.filter(ext => workspace?.extensions.includes(ext.name))
      .flatMap(ext => (ext.tools ?? []).filter(tool => !names.includes(tool.name)));
    return { instructions, extensions: [...selected, turnBudget], ...(locations && { tools: unsupported?.length ? { remove: unsupported } : null }) };
  }
  function settings(profile: Profile, input: ConversationInput, isChild = false, backend?: WorkspaceBinding, location?: WorkspaceChoice): AgentChange {
    const turnLimit = profileTurnLimit(profile, isChild);
    return {
      ...modelSettings(input.model ?? profile.model ?? providers.defaultModel(), input.thinkingLevel, profile.thinkingLevel),
      ...grants(profile, isChild, locations || location === 'none' ? backend : workspace, location),
      maxTurns: Math.min(profile.maxTurns ?? turnLimit, turnLimit)
    };
  }
  function profileTurnLimit(profile: Profile, isChild: boolean) {
    return options.maxTurns === undefined && !isChild && (profile.id === 'developer'
      || (profile.allEnabledExtensions && workspaceGranted(profile))) ? 50 : maxTurns;
  }

  async function migrateUnifiedProfile() {
    if (!unifiedProfile) return;
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit(async tx => {
        const page = await tx.scanConversations({ order: 'ascending' }, 100, cursor);
        for (const { id, owner } of page.items) {
          const meta = await tx.doc(Chat, id);
          if (meta.profile !== unifiedProfile.id && (profilesById.has(meta.profile) || !retiredProfiles.has(meta.profile))) continue;
          meta.profile = unifiedProfile.id;
          if (meta.worker && retiredProfiles.has(meta.worker.profile) && !profilesById.has(meta.worker.profile)) {
            meta.worker.profile = unifiedProfile.id;
          }
          const limit = meta.independentWorker ? workerMaxTurns : profileTurnLimit(unifiedProfile, !!owner);
          await configure(tx, id, {
            ...grants(unifiedProfile, !!owner, boundWorkspace(meta), locationOf(meta)),
            maxTurns: Math.min(unifiedProfile.maxTurns ?? limit, limit)
          });
        }
        return page;
      }, context);
      cursor = page.next;
    } while (cursor);
  }
  function workspaceToolGranted(profile: Profile | undefined, name: string) {
    return !!workspace && !!profile && extensions.some(extension => workspace.extensions.includes(extension.name)
      && profile.extensions.includes(extension.name) && !!extension.tools?.some(tool => tool.name === name));
  }
  // A call parked under a previous workspace, or for a profile that lost the tool, is stale. It can still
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
      const current = request.workspaceScope === projectScope(meta) && workspaceToolGranted(profilesById.get(meta.profile), slot.name);
      requests.set(slot, { taskId: String(slot.taskId), park, ...visibleArguments(request.arguments), ...(!current && { stale: true as const }) });
    }
    return requests;
  }
  if (!profiles.length || profilesById.size !== profiles.length) throw new Error('Provide distinct profiles.');
  for (const profile of profiles) {
    for (const id of profile.delegates ?? []) {
      if (!profilesById.has(id)) throw new Error(`Profile ${profile.id} delegates to an unknown profile: ${id}`);
    }
  }

  const databasePath = resolve(options.dataDir, 'durable.sqlite');
  for (const profile of profiles) settings(profile, { thinkingLevel: profile.thinkingLevel });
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
  function sleepingDelegations(view: ConversationView, meta: Metadata) {
    const live: LiveState = view.docs['pi.live'] ?? {};
    const children = (live.tools ?? []).flatMap(slot => {
      const child = slot.status === 'sleeping' ? delegatedConversation(slot.name, slot.details) : undefined;
      return child === undefined ? [] : [child];
    });
    if (meta.worker?.status === 'running') children.push(meta.worker.child);
    return children;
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

  async function create(input: ConversationInput = {}, requestId?: string) {
    validateRequestId(requestId);
    let location = input.location;
    let checked: WorkspaceBinding | undefined;
    let defaultYolo: boolean | undefined;
    const save = () => harness.commit(async tx => {
      const receipt = requestId ? await tx.doc(ChatCreation, requestId.toLowerCase(), null) : undefined;
      const preferences = locations?.settings();
      defaultYolo ??= receipt?.input === undefined ? preferences?.defaultYolo === true : receipt.defaultYolo === true;
      // Omitted YOLO matched false on older receipts. With the default on, omission differs from an explicit choice.
      const fields = receipt && { title: input.title, profile: input.profile, model: input.model,
        thinkingLevel: input.thinkingLevel, yolo: input.yolo ?? (defaultYolo ? null : false), project: input.project };
      const signature = fields && JSON.stringify({ ...fields, location: input.location });
      // Before locations, only SSH could leave an unfinished receipt while opening a named project.
      const reservedLocation = receipt?.location ?? (receipt?.input !== undefined && receipt.id === undefined && input.project ? 'ssh' : undefined);
      if (receipt?.input !== undefined && receipt.input !== signature) {
        const pinned = receipt.id === undefined ? reservedLocation : locationOf(await tx.doc(Chat, receipt.id));
        if (!locations || !input.location || input.location !== pinned || receipt.input !== JSON.stringify(fields)) {
          throw new RuntimeError(409, 'Request ID was already used for another conversation.');
        }
      }
      if (receipt?.id !== undefined) return receipt.id;
      const profile = getProfile(input.profile);
      const eligible = workspaceAvailable(profile);
      if (preferences) location ??= reservedLocation ?? (eligible ? preferences.defaultLocation ?? 'none' : 'none');
      const backend = eligible ? at(location) : undefined;
      if (location && location !== 'none' && (!locations || !eligible)) throw new RuntimeError(400, 'This profile cannot use the selected workspace.');
      if (locations && location && location !== 'none' && !backend) {
        throw new RuntimeError(409, workspaceLocationLabels[location] + ' is unavailable. Choose an enabled location or check Project workspace in Settings.');
      }
      if (input.yolo && !backend) throw new RuntimeError(400, 'This profile has no available workspace.');
      const projects = backend?.projects;
      const canOpen = projects && backend?.openProject;
      const name = input.project ?? (canOpen ? defaultDevelopmentProject : projects?.[0]?.id);
      const project = projects?.find(p => p.id === name);
      const changes = settings(profile, input, false, backend, location);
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
      meta.createdAt = Date.now(); meta.profile = profile.id;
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
    return currentSnapshot((await harness.conversation(saved, context))!);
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
      // Keep that identity when the owner turns YOLO off or changes profile.
      if (!meta.location && locationOf(meta) === 'docker' && meta.yoloScope) meta.projectScope ??= meta.yoloScope;
      if (patch.location !== undefined && patch.location !== locationOf(meta)) throw new RuntimeError(409, 'Start a new chat to select another workspace location.');
      if (patch.project !== undefined && patch.project !== meta.project) throw new RuntimeError(409, 'Start a new chat to select another project.');
      if (patch.title !== undefined) meta.title = title(patch.title);
      if (patch.archived !== undefined) meta.archived = patch.archived;
      if (patch.profile !== undefined || patch.model !== undefined || patch.thinkingLevel !== undefined || patch.yolo !== undefined) {
        if ((await tx.doc(LiveDoc, conv.id)).run) throw new RuntimeError(409, 'Wait for this run to finish before changing settings.');
        if (patch.profile !== undefined) {
          const profile = getProfile(patch.profile);
          await configure(tx, conv.id, settings(profile, patch, false, boundWorkspace(meta), locationOf(meta)));
          if (meta.profile !== profile.id) delete meta.yoloScope;
          meta.profile = profile.id;
        } else if (patch.model !== undefined || patch.thinkingLevel !== undefined) {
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
    for (const slot of (await tx.doc(LiveDoc, id)).tools ?? []) {
      const child = slot.status === 'done' ? undefined : delegatedConversation(slot.name, slot.details);
      if (child !== undefined) await markTimeLimit(tx, child);
    }
  }
  async function budgetOwner(tx: Tx, id: ConversationId) {
    return (await tx.doc(Chat, id)).independentWorker ? id : (await tx.conversation(id))?.owner?.conversationId ?? id;
  }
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
    for (const slot of live.tools ?? []) {
      const child = slot.status === 'sleeping' ? delegatedConversation(slot.name, slot.details) : undefined;
      if (child !== undefined && await streamingReply(tx, child)) return true;
    }
    return false;
  }
  async function waitingForUser(tx: Tx, id: ConversationId) {
    const read = (id: ConversationId) => tx.doc(LiveDoc, id);
    if (await awaitingApproval(read, id)) return true;
    const worker = (await tx.doc(Chat, id)).worker;
    if (!worker?.waiter) return false;
    const parked = (await read(id)).tools?.some(slot => slot.taskId === worker.waiter && slot.status === 'sleeping');
    return !!parked && await awaitingApproval(read, worker.child);
  }
  async function expire(conv: Conversation, submissionId: SubmissionId, recovering = false) {
    if (closed) return;
    // A chat without routines keeps no routines document. Only the scheduler, on this line, starts a routine's run.
    const scheduled = await hasRoutines(harness, conv.id);
    const state = await conv.commit(async tx => {
      if ((await tx.submission(submissionId))?.status !== 'placed') return;
      const meta = await tx.doc(Chat, conv.id);
      const deadline = meta.deadline + (meta.toolTime?.limitMs ?? 0) + (meta.workerWait ? meta.workerWait.until - meta.workerWait.start : 0);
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
      if (scheduled) await routines.timeLimit(tx, conv.id, [submissionId, ...(await tx.doc(LiveDoc, conv.id)).run?.inputs ?? []]);
      return 'expired';
    }, context);
    if (state === 'expired') await conv.abort(context);
    else if (state !== undefined && !closed) {
      disarm(submissionId);
      timers.set(submissionId, clock.setTimer(() => {
        timers.delete(submissionId);
        return exclusive(() => expire(conv, submissionId)).catch(() => { /* Store errors end the harness. */ });
      }, Math.max(1, state - clock.now())));
    }
  }
  async function arm(conv: Conversation, submissionId: SubmissionId, recovering = false) {
    const submission = await harness.submission(submissionId, context);
    if (!submission || closed) return;
    void submission.wait(context).then(() => disarm(submissionId), () => disarm(submissionId));
    await expire(conv, submissionId, recovering);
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
      // The parent's admission covers its foreground specialist. Pi runs tool calls sequentially,
      // and specialist conversations cannot delegate again. A run waiting for the user holds no slot.
      let roots = 0;
      for (const submission of pending) {
        if ((await tx.conversation(submission.conversationId))?.owner) continue;
        if (await waitingForUser(tx, submission.conversationId)) continue;
        if (++roots >= maxConcurrentRuns) throw new AdmissionBusy(429, 'The concurrent run limit has been reached.');
      }
    }
    async function place(draft: InputSubmissionDraft) {
      const id = await conv.admit(tx, draft);
      const profile = profilesById.get(meta.profile);
      // Reapply current grants, including revocations. Pi records no change for equal values.
      await configure(tx, conv.id, profile ? grants(profile, false, boundWorkspace(meta), locationOf(meta)) : { extensions: [] });
      delete meta.workerWait;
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
    return async (tx: Tx, item: RoutineInput & { id: string }, scheduledAt: number) => {
      const { place } = await admission(tx, conv, submissions);
      return place({ type: 'input', content: item.prompt, whenBusy: 'reject',
        requestId: `routine:${item.id}:${scheduledAt}`,
        entry: { kind: RoutineMessage.kind, data: { routineId: item.id, name: item.name, scheduledAt } }
      });
    };
  }
  async function submit(id: string, text: string, requestId: string, attachments?: AttachmentBatch, textFiles: readonly TextFile[] = []) {
    validateRequestId(requestId);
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
    // Include foreground specialists and independent workers, even if their parent is idle.
    const chats = new Set(tasks.map(task => task.record.conversationId));
    const runs = await harness.commit(async tx => {
      const result = new Set<TaskId>();
      for (const id of chats) {
        const meta = await tx.doc(Chat, id);
        const location = locationOf(meta);
        if (!location || location === 'none' || !disabled.includes(location)) continue;
        if (meta.worker?.status === 'running') meta.worker.stopping = true;
        const live = await tx.doc(LiveDoc, id);
        const hasWork = live.tools?.some(slot => slot.status !== 'done' && (
          approvalDetails(slot.details) || workspaceToolGranted(profilesById.get(meta.profile), slot.name) ||
          workers.tools?.some(tool => tool.name === slot.name)
        ));
        if (live.run && (hasWork || meta.independentWorker)) result.add(live.run.taskId);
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
    await migrateUnifiedProfile();
    if (locations) {
      unsubscribeLocations = locations.subscribe?.(notifyLocations);
      const preferences = locations.settings();
      // A restart may have interrupted a save after persistence but before cancelling parked calls.
      await interruptLocations(workspaceLocations.filter(id => !preferences.enabled.includes(id)));
    }
    const { submissions } = await harness.inspect(context);
    // Project commands are replay-unsafe. Return unused tool time before arming any submission can resume the scheduler.
    if (submissions.length) await harness.commit(async tx => {
      for (const { conversationId } of submissions) finishToolTime(await tx.doc(Chat, conversationId), clock.now());
    }, context);
    for (const pending of submissions) {
      const conv = await harness.conversation(pending.conversationId, context);
      if (!conv || !await harness.snapshot(Chat, conv.id, context)) continue;
      // Foreground specialists share their parent's clock. Independent workers restore their own timer.
      if (await conv.commit(async tx => await budgetOwner(tx, conv.id) === conv.id, context)) await arm(conv, pending.id, true);
    }
    harness.resume();
  } catch (error) {
    await close(); throw error;
  }
  async function history(id: string, before: number) {
    if (!Number.isSafeInteger(before) || before < 1) throw new RuntimeError(400, 'Invalid history cursor.');
    const conv = await find(id);
    const page = await conv.entries({ maxEntryId: before as EntryId }, transcriptPageSize + 1, undefined, context);
    return { messages: messages(page.items.slice(0, transcriptPageSize).reverse()), before: page.items[transcriptPageSize]?.id };
  }
  return {
    get models() { return providers.catalog(); }, chatgpt: providers.chatgpt,
    get workspaceSettings() { return locations?.settings(); },
    get unavailableWorkspaceExtensions(): readonly string[] {
      return locations && !locations.settings().enabled.some(id => locations.binding(id)) ? workspace!.extensions : [];
    },
    setWorkspaceSettings,
    get profiles() {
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
      return profiles.map(({ id, name, model, thinkingLevel }) => ({
        id, name, model: model ?? providers.defaultModel(), thinkingLevel,
        ...(workspaceAvailable(profilesById.get(id)) && {
          ...(choices && prefs && { locations: choices, defaultLocation: prefs.defaultLocation,
            ...(prefs.defaultYolo && { defaultYolo: true as const }) }),
          ...(backend && { workspace: true as const, ...projectOptions(backend) }) })
      }));
    },
    routines: { list: async (id: string) => listRoutines(harness, (await find(id)).id), listAll: () => listWorkspaceRoutines(harness),
      create: routines.create, edit: routines.edit, setPaused: routines.setPaused, remove: routines.remove },
    list, waitingForApproval, search, create, configure: patch, submit, resume, history, watch, close, closed: harness.closed,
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
