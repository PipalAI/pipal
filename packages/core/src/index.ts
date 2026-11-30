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
  AgentDoc, ConversationBusy, Harness, LiveDoc, configure, createRegistry, defineDocFamily,
  type HarnessInspection, type InputSubmissionDraft, type AgentChange, type AgentState, type Conversation, type ConversationView, type ConversationId,
  type Cursor, type DocumentWatch, type EntryId, type EntryRecord, type Extension, type LiveState, type SubmissionId, type TaskId, type ToolSlot, type Tx,
  type ToolExecutionApi, type WatchCall
} from '@earendil-works/pi-durable';
import { createHostedSearchExtension } from './hosted-search.ts';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type {
  AttachmentInfo, ChatMessage, RoutineInput, ConversationInput, ConversationPatch, ConversationSnapshot, ConversationSummary, Profile, TextFile, ThinkingLevel,
  WorkspaceApprovalRequest
} from './contracts.ts';
import { formatMessageText, messageLimit, searchQueryLimit } from './contracts.ts';
import { createDelegateExtension } from './delegate.ts';
import { modelRegistry, type ModelRegistryOptions } from './models.ts';
import {
  Chat, RoutineMessage, ResumeMessage, AttachmentMessage, delegatedConversation, messages, snapshot, summary, topLevelConversations, type Metadata,
  type SpecialistRequests
} from './view.ts';
import { acquireStoreLock } from './store-lock.ts';
import { readSessionInfo } from './session-info.ts';
import { createTranscriptIndex } from './transcript-search.ts';
import { findWebArtifact } from './web-artifacts.ts';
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
const ChatCreation = defineDocFamily<{ id?: ConversationId; input?: string }, null>({
  kind: 'pipal.chat-creation', scope: 'session', family: true, version: 1,
  initial: () => ({}), checkpointWhen: () => true
});
const defaultProfile: Profile = {
  id: 'chat', name: 'Chat', instructions: 'You are a helpful general-purpose assistant.', extensions: []
};
export interface RuntimeOptions extends ModelRegistryOptions {
  profiles?: readonly Profile[];
  extensions?: readonly Extension[];
  delegationEnabled?: boolean;
  workspaceApproval?: { scope: string; extensions: readonly string[] };
  maxConcurrentRuns?: number;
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

/** Acquire exclusive ownership before loading host modules or opening any store. */
export async function createRuntime(options: RuntimeOptions,
  initialize?: () => Promise<Pick<RuntimeOptions, 'profiles' | 'extensions' | 'workspaceApproval'>>) {
  const release = acquireStoreLock(options.dataDir);
  try {
    return await openRuntime({ ...options, ...await initialize?.() }, release);
  } catch (error) {
    release();
    throw error;
  }
}

async function openRuntime(options: RuntimeOptions, release: () => void) {
  let providers: ReturnType<typeof modelRegistry>;
  const {
    profiles = [defaultProfile], delegationEnabled = true,
    maxTurns = 20, maxConcurrentRuns = 2, runTimeoutMs = 120_000, clock = systemClock
  } = options;
  const profilesById = new Map(profiles.map(profile => [profile.id, profile]));
  const extensions = [...options.extensions ?? []];
  if (options.hostedSearchEnabled) extensions.push(createHostedSearchExtension(profilesById));
  const workspace = options.workspaceApproval;
  function workspaceGranted(profile?: Profile) {
    return !!workspace && !!profile?.extensions.some(name => workspace.extensions.includes(name));
  }
  function workspaceAvailable(profile?: Profile) {
    return workspaceGranted(profile) || !!(delegationEnabled && profile?.delegates?.some(id => workspaceGranted(profilesById.get(id))));
  }
  for (const [key, value] of Object.entries({ maxTurns, maxConcurrentRuns, runTimeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`Invalid runtime limit: ${key}`);
  }

  const registry = createRegistry();
  // A stored call can wake after the host configuration changes. Keep its definition
  // available for recovery and check the current grant at each execution.
  const delegate = createDelegateExtension(async (tx, parentId, target) => {
    const meta = await tx.doc(Chat, parentId);
    const caller = profilesById.get(meta.profile);
    if (!delegationEnabled || !caller?.delegates?.includes(target) || (await tx.conversation(parentId))?.owner) {
      throw new Error('This profile does not permit delegation to that specialist.');
    }
  }, async (tx, parentId, childId, target, task) => {
    const profile = getProfile(target);
    const parent = await tx.doc(Chat, parentId);
    const parentModel = (await tx.doc(AgentDoc, parentId)).model;
    const model = profile.model ?? (parentModel && `${parentModel.provider}/${parentModel.modelId}`);
    await configure(tx, childId, settings(profile, { model }, true));
    const child = await tx.doc(Chat, childId);
    child.profile = profile.id;
    child.title = task.trim().slice(0, 160);
    child.createdAt = Date.now();
    if (workspace && parent.yoloScope === workspace.scope && workspaceGranted(profile)) child.yoloScope = workspace.scope;
  });
  registry.install(delegate);
  const routines = createRoutines({
    conversation: id => harness.conversation(id, context), writable, exclusive, prepare: prepareRoutineAdmission, armDeadline: arm
  });
  registry.install(routines.extension);
  // Pi calls execute again on a parked wake or a replay-safe recovery, without
  // rerunning beforeTool. Check the current allowlist at that same execution boundary.
  for (const extension of extensions) {
    if (extension.name === routines.extension.name) throw new Error('pipal.routines is reserved by the scheduling runtime.');
    const scope = workspace?.extensions.includes(extension.name) ? workspace.scope : undefined;
    registry.install({
      ...extension,
      tools: extension.tools?.map(tool => ({
        ...tool,
        ...(scope !== undefined && tool.name !== 'read' && { callers: tool.callers?.filter(caller => caller === 'model') ?? ['model'] as const }),
        async execute(args, api, ctx) {
          // Every workspace action but read waits for the user. A woken call reads the decision sent
          // under the key it slept on, and its park names the workspace it asked under.
          const gate = tool.name === 'read' ? undefined : scope;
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
          // An approval given under a previous workspace never runs here: the call asks again, on a key of its own.
          if (gate !== undefined && meta?.yoloScope !== gate && decided?.scope !== gate) {
            // The details name the park, so a decision applies only to the request that the user saw.
            const park = { workspaceScope: gate, parks: (parked?.parks ?? 0) + 1 };
            await api.details({ workspaceScope: gate, arguments: JSON.stringify(args, null, 2), requestedAt: clock.now(), park: park.parks }, ctx);
            return { kind: 'sleep', signals: [approvalKey(park)], checkpoint: park };
          }
          return tool.execute(args, api, withContextValue<ToolTime>(workspaceToolTime,
            (limitMs, operation) => runOnToolTime(api, ctx, limitMs, operation), ctx));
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
  function grants(profile: Profile, isChild = false) {
    const selected = profile.extensions.map(name => {
      const ext = extensions.find(e => e.name === name);
      if (!ext) throw new Error(`Profile ${profile.id} requires a disabled extension: ${name}`);
      return ext;
    });
    let instructions = profile.instructions;
    if (!isChild && delegationEnabled && profile.delegates?.length) {
      selected.push(delegate);
      instructions = delegationInstructions(instructions, profile.delegates);
    }
    return { instructions, extensions: selected };
  }
  function settings(profile: Profile, input: ConversationInput, isChild = false): AgentChange {
    return {
      ...modelSettings(input.model ?? profile.model ?? providers.defaultModel(), input.thinkingLevel, profile.thinkingLevel),
      ...grants(profile, isChild),
      maxTurns: Math.min(profile.maxTurns ?? maxTurns, maxTurns)
    };
  }
  // AgentDoc stores extension names. Reapply current grants on admission, including
  // revocations and older selections saved as edits of the harness default list.
  function savedChatChange(agent: AgentState, profile?: Profile): AgentChange | undefined {
    const fresh = profile ? grants(profile) : { instructions: agent.instructions, extensions: [] };
    const stored = agent.extensions;
    const changed = !Array.isArray(stored) || stored.length !== fresh.extensions.length
      || fresh.extensions.some((ext, i) => stored[i] !== ext.name);
    if (changed || agent.instructions !== fresh.instructions) return fresh;
  }
  function workspaceToolGranted(profile: Profile | undefined, name: string) {
    return !!workspace && !!profile && extensions.some(extension => workspace.extensions.includes(extension.name)
      && profile.extensions.includes(extension.name) && !!extension.tools?.some(tool => tool.name === name));
  }
  // A call parked under a previous workspace, or for a profile that lost the tool, is stale. It can still
  // be decided: deny ends it, and approve makes it ask again or fail.
  async function approvalRequest(profile: string, slot: ToolSlot): Promise<WorkspaceApprovalRequest | undefined> {
    const request = slot.status === 'sleeping' && slot.taskId !== undefined ? approvalDetails(slot.details) : undefined;
    if (!request) return;
    // A call parked by an earlier build names its park only in the key it sleeps on.
    let park = request.park;
    if (park === undefined) {
      const task = (await harness.getTask(slot.taskId!, context))?.state;
      const key = task?.status === 'sleeping' ? task.signals?.find(item => item.signal === WorkspaceDecision.name)?.key : undefined;
      park = key === undefined ? undefined : decisionPark(key, request.workspaceScope);
      if (park === undefined) return;
    }
    const current = request.workspaceScope === workspace?.scope && workspaceToolGranted(profilesById.get(profile), slot.name);
    return { taskId: String(slot.taskId), park, ...visibleArguments(request.arguments), ...(!current && { stale: true as const }) };
  }
  /** The workspace requests of a chat's live tool slots. */
  async function approvalRequests(profile: string, slots: readonly ToolSlot[] = []) {
    const requests = new Map<ToolSlot, WorkspaceApprovalRequest>();
    for (const slot of slots) {
      const request = await approvalRequest(profile, slot);
      if (request) requests.set(slot, request);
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
  providers = modelRegistry(options);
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
      retry: { maxRetries: 2, baseDelayMs: 250, maxAgentDelayMs: 5_000 },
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
  async function writable(id: string) {
    const conv = await find(id);
    if (await conv.commit(async tx => (await tx.conversation(conv.id))?.owner, context)) {
      throw new RuntimeError(409, 'Use the parent conversation to manage this delegated task.');
    }
    return conv;
  }

  // A chat also shows the workspace requests that the specialists of its sleeping delegate calls wait on.
  // Specialists cannot delegate, so the requests are one level down.
  function sleepingDelegations(view: ConversationView) {
    const live: LiveState = view.docs['pi.live'] ?? {};
    return (live.tools ?? []).flatMap(slot => {
      const child = slot.status === 'sleeping' ? delegatedConversation(slot.name, slot.details) : undefined;
      return child === undefined ? [] : [child];
    });
  }
  async function specialistRequests(view: ConversationView) {
    const requests = new Map<ConversationId, { name: string; approval: WorkspaceApprovalRequest }[]>();
    for (const child of sleepingDelegations(view)) {
      const [chat, live] = await Promise.all([harness.snapshot(Chat, child, context), harness.snapshot(LiveDoc, child, context)]);
      const approvals = chat ? await approvalRequests(chat.profile, live?.tools) : new Map();
      const waiting = (live?.tools ?? []).flatMap(slot => {
        const approval = approvals.get(slot);
        return approval ? [{ name: slot.name, approval }] : [];
      });
      if (waiting.length) requests.set(child, waiting);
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
    const scope = workspaceAvailable(profilesById.get(meta.profile)) ? workspace?.scope : undefined;
    const approvals = await approvalRequests(meta.profile, (view.docs['pi.live'] as LiveState | undefined)?.tools);
    return snapshot(meta, view, {
      used: measured?.used ?? 0, limit: limit && limit > 0 ? limit : null,
      source: ref && measured?.reportedModel === `${ref.provider}/${ref.modelId}` ? 'reported' : 'estimated'
    }, scope, slot => approvals.get(slot), requests ?? await specialistRequests(view), transcript);
  }
  async function* watch(id: string, signal: AbortSignal, { reuseMessages = false } = {}): AsyncGenerator<ConversationSnapshot> {
    const conv = await find(id);
    const ctx = withAbortSignal(signal, context);
    const view = await conv.watch(ctx, { min: transcriptPageSize });
    // The live state of each specialist that a sleeping delegate call runs.
    const specialists = new Map<ConversationId, DocumentWatch<LiveState>>();
    try {
      const meta = await harness.watchDoc(Chat, conv.id, ctx);
      if (!meta) throw new RuntimeError(404, 'Conversation not found.');
      try {
        // Pi keeps each watch's latest value. Coalesce notifications while the reader is slow.
        // A change of this chat sends a snapshot, and a specialist's change only when its requests change.
        let next = Promise.withResolvers<void>();
        let ended = false;
        let changedHere = true;
        const changed = async (call: WatchCall<unknown>) => { if (call.kind === 'value') { changedHere = true; next.resolve(); } };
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
          const children = sleepingDelegations(current);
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
          const requests = await specialistRequests(current);
          const key = JSON.stringify([...requests]);
          if (send || key !== shown) {
            shown = key;
            // Read-only consumers can share the projection while Pi changes just the live generation.
            if (reuseMessages && previousEntries !== current.entries) {
              previousEntries = current.entries;
              transcript = messages(current.entries);
            }
            yield await readSnapshot(conv, meta.value, current, requests, transcript);
          }
          await next.promise;
          next = Promise.withResolvers<void>();
        }
      } finally { await meta.stop(); }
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
    const id = await harness.commit(async tx => {
      const receipt = requestId ? await tx.doc(ChatCreation, requestId.toLowerCase(), null) : undefined;
      const signature = receipt && JSON.stringify({ title: input.title, profile: input.profile, model: input.model,
        thinkingLevel: input.thinkingLevel, yolo: !!input.yolo });
      if (receipt && receipt.id !== undefined) {
        if (receipt.input !== signature) throw new RuntimeError(409, 'Request ID was already used for another conversation.');
        return receipt.id;
      }
      const profile = getProfile(input.profile);
      if (input.yolo && !workspaceAvailable(profile)) throw new RuntimeError(400, 'This profile has no isolated project.');
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await configure(tx, id, settings(profile, input));
      const meta = await tx.doc(Chat, id);
      meta.title = title(input.title ?? 'New conversation');
      meta.createdAt = Date.now(); meta.profile = profile.id;
      if (input.yolo && workspace) meta.yoloScope = workspace.scope;
      if (receipt) { receipt.id = id; receipt.input = signature; }
      return id;
    }, context);
    return currentSnapshot((await harness.conversation(id, context))!);
  }
  async function list() {
    const items: ConversationSummary[] = [];
    for await (const id of topLevelConversations(harness)) {
      const meta = await harness.snapshot(Chat, id, context);
      if (meta) items.push(summary(id, meta, (await harness.snapshot(AgentDoc, id, context))!, workspaceAvailable(profilesById.get(meta.profile)) ? workspace?.scope : undefined));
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
        rows.push(summary(id, meta, await tx.doc(AgentDoc, id), workspaceAvailable(profilesById.get(meta.profile)) ? workspace?.scope : undefined));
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
      if (patch.title !== undefined) meta.title = title(patch.title);
      if (patch.archived !== undefined) meta.archived = patch.archived;
      if (patch.profile !== undefined || patch.model !== undefined || patch.thinkingLevel !== undefined || patch.yolo !== undefined) {
        if ((await tx.doc(LiveDoc, conv.id)).run) throw new RuntimeError(409, 'Wait for this run to finish before changing settings.');
        if (patch.profile !== undefined) {
          const profile = getProfile(patch.profile);
          await configure(tx, conv.id, settings(profile, patch));
          if (meta.profile !== profile.id) delete meta.yoloScope;
          meta.profile = profile.id;
        } else if (patch.model !== undefined || patch.thinkingLevel !== undefined) {
          const agent = await tx.doc(AgentDoc, conv.id);
          const modelId = patch.model ?? `${agent.model?.provider}/${agent.model?.modelId}`;
          await configure(tx, conv.id, modelSettings(modelId, patch.thinkingLevel, agent.thinkingLevel));
        }
        if (patch.yolo !== undefined) {
          if (patch.yolo) {
            if (!workspace || !workspaceAvailable(profilesById.get(meta.profile))) throw new RuntimeError(400, 'This profile has no isolated project.');
            meta.yoloScope = workspace.scope;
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
  async function runOnToolTime<T>(api: ToolExecutionApi, ctx: Context, limitMs: number, operation: () => Promise<T>) {
    if (!Number.isSafeInteger(limitMs) || limitMs < 1 || limitMs > 3_600_000) throw new Error('Invalid workspace tool timeout.');
    const root = await api.commit(async tx => {
      const id = (await tx.conversation(api.conversationId))?.owner?.conversationId ?? api.conversationId;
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
  async function expire(conv: Conversation, submissionId: SubmissionId, recovering = false) {
    if (closed) return;
    // A chat without routines keeps no routines document. Only the scheduler, on this line, starts a routine's run.
    const scheduled = await hasRoutines(harness, conv.id);
    const state = await conv.commit(async tx => {
      if ((await tx.submission(submissionId))?.status !== 'placed') return;
      const meta = await tx.doc(Chat, conv.id);
      const deadline = meta.deadline + (meta.toolTime?.limitMs ?? 0);
      const now = clock.now();
      if (deadline > now) return deadline;
      // The decision arms the deadline again.
      if (await awaitingApproval(id => tx.doc(LiveDoc, id), conv.id)) return;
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
    const agent = await tx.doc(AgentDoc, conv.id);
    const model = getModel(`${agent.model?.provider}/${agent.model?.modelId}`);
    const { run } = await tx.doc(LiveDoc, conv.id);
    if (run) throw new AdmissionBusy(409, 'This conversation is already running.', run.taskId);
    if (pending.length >= maxConcurrentRuns) {
      // The parent's admission covers its foreground specialist. Pi runs tool calls sequentially,
      // and specialist conversations cannot delegate again. A run waiting for the user holds no slot.
      let roots = 0;
      for (const submission of pending) {
        if ((await tx.conversation(submission.conversationId))?.owner) continue;
        if (await awaitingApproval(id => tx.doc(LiveDoc, id), submission.conversationId)) continue;
        if (++roots >= maxConcurrentRuns) throw new AdmissionBusy(429, 'The concurrent run limit has been reached.');
      }
    }
    async function place(draft: InputSubmissionDraft) {
      let id: SubmissionId;
      try { id = await conv.admit(tx, draft); }
      catch (error) {
        if (error instanceof ConversationBusy) throw new AdmissionBusy(409, 'This conversation is already running.');
        throw error;
      }
      const profile = profilesById.get(meta.profile);
      const change = savedChatChange(agent, profile);
      if (change) await configure(tx, conv.id, change);
      meta.deadline = clock.now() + runTimeoutMs;
      meta.replyGraceMs = Math.min(runTimeoutMs, 90_000);
      delete meta.toolTime;
      delete meta.timeLimit;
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
        const failure = (await tx.doc(LiveDoc, conv.id)).runFailure;
        if (failure?.reason !== 'aborted' || String(failure.taskId) !== runId) {
          throw new RuntimeError(409, 'This response is no longer available to resume.');
        }
        // Pi omits aborted assistant messages from model context. Supply the visible tail of this attempt only.
        const last = (await tx.scanEntries({ conversationId: conv.id, minEntryId: failure.first }, 1)).items[0];
        const partial = last?.byTaskId === failure.taskId && last.model?.find(message => message.role === 'assistant' && message.stopReason === 'aborted');
        const tail = partial ? contentText(partial.content).slice(-messageLimit / 2) : '';
        const content = 'Continue the previous request from the saved conversation and tool results. Check the workspace before retrying an interrupted action.'
          + (tail ? '\nContinue from the end of your interrupted reply. Its last visible text was:\n' + JSON.stringify(tail) : '');
        const receipt = await place({ type: 'input', requestId, content, entry: { kind: ResumeMessage.kind }, whenBusy: 'reject' });
        return { id: receipt, fresh: true };
      }, context);
      if (result.fresh) await arm(conv, result.id);
      return { id: String(result.id), requestId };
    });
  }
  function close() {
    if (closed) return closed;
    for (const stopTimer of timers.values()) stopTimer();
    closed = Promise.all([line, searches]).then(() => harness.close(context))
      .finally(() => index?.close()).finally(() => providers.close()).finally(release);
    return closed;
  }
  try {
    const { submissions } = await harness.inspect(context);
    // Project commands are replay-unsafe. Return unused tool time before arming any submission can resume the scheduler.
    if (submissions.length) await harness.commit(async tx => {
      for (const { conversationId } of submissions) finishToolTime(await tx.doc(Chat, conversationId), clock.now());
    }, context);
    for (const pending of submissions) {
      const conv = await harness.conversation(pending.conversationId, context);
      if (!conv || !await harness.snapshot(Chat, conv.id, context)) continue;
      // Pi aborts an owned specialist with its parent. Only the top-level run has a timer.
      if (!await conv.commit(async tx => (await tx.conversation(conv.id))?.owner, context)) await arm(conv, pending.id, true);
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
    get profiles() {
      return profiles.map(({ id, name, model, thinkingLevel }) => ({
        id, name, model: model ?? providers.defaultModel(), thinkingLevel,
        ...(workspaceAvailable(profilesById.get(id)) && { workspace: true as const })
      }));
    },
    routines: { list: async (id: string) => listRoutines(harness, (await find(id)).id), listAll: () => listWorkspaceRoutines(harness),
      create: routines.create, edit: routines.edit, setPaused: routines.setPaused, remove: routines.remove },
    list, waitingForApproval, search, create, configure: patch, submit, resume, history, watch, close, closed: harness.closed,
    async get(id: string) { return currentSnapshot(await find(id)); },
    async webArtifact(id: string, artifactId: string) {
      const conv = await find(id);
      const entry = await conv.commit(tx => findWebArtifact(tx, conv.id, artifactId), context);
      if (!entry) throw new RuntimeError(404, 'Web artifact not found.');
      return entry.data;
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
          if (!record || record.conversationId !== conv.id || record.state.status !== 'sleeping') return;
          // The call sleeps on the workspace it asked under, which may be a previous one.
          const key = record.state.signals?.find(item => item.signal === WorkspaceDecision.name)?.key;
          if (key === undefined) return;
          // The call may have asked again since the user saw the request, for example after an approval under an earlier workspace.
          const current = decisionPark(key, request.workspaceScope);
          if (current !== park || (request.park ?? current) !== park) return 'changed';
          // A specialist shares its parent's budget. Delegation is one level deep.
          const root = (await tx.conversation(conv.id))?.owner?.conversationId ?? conv.id;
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
