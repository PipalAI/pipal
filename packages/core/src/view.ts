import { setImmediate } from 'node:timers/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AgentState, ConversationId, ConversationView, Cursor, EntryRecord, Harness, InboxState, LiveState, Page, TaskId, ToolSlot } from '@earendil-works/pi-durable';
import { defineDoc, defineEntry } from '@earendil-works/pi-durable';
import type { Message } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import type {
  AttachmentInfo, ChatMessage, ConversationSnapshot, ConversationSummary, Delegation, RetrySchedule,
  TextFile, WebArtifactRef, WorkspaceApprovalRequest, WorkspaceChoice
} from './contracts.ts';
import type { Worker } from './workers.ts';
import { timeLimitError } from './contracts.ts';
import { RuntimeError } from './errors.ts';
import { modelFailure } from './model-failure.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { publishArtifactTool, readArtifactTool, artifactMetadata } from './web-artifacts.ts';

export const AttachmentMessage = defineEntry<{ text: string; attachments: AttachmentInfo[]; textFiles?: TextFile[] }>('pipal.attachment-message');
export const RoutineMessage = defineEntry<{ routineId: string; name: string; scheduledAt: number; workspaceName?: string }>('pipal.routine-message');
export const WorkspaceChange = defineEntry<{ text: string }>('pipal.workspace-change');
export const ResumeMessage = defineEntry('pipal.resume');
export const resumeLabel = 'Resume response';

/** The specialist conversation a delegate call's details name. */
export function delegatedConversation(name: string, details: unknown) {
  if (!['delegate', 'continue_delegate', 'delegation_status', 'wait_delegate'].includes(name) || !details || typeof details !== 'object'
      || !('conversationId' in details) || typeof details.conversationId !== 'number'
      || !Number.isSafeInteger(details.conversationId) || details.conversationId < 1) return;
  return details.conversationId as ConversationId;
}

function artifactRef(value: unknown): WebArtifactRef[] {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !('conversationId' in value)
      || typeof value.conversationId !== 'string' || !('title' in value) || typeof value.title !== 'string') return [];
  const revises = 'revises' in value && typeof value.revises === 'string' ? value.revises : undefined;
  return [{ id: value.id, conversationId: value.conversationId, title: value.title, ...('kind' in value && value.kind === 'file' && { kind: 'file' }), ...(revises !== undefined && { revises }) }];
}

/** Pending workspace requests by delegated conversation. */
export type SpecialistRequests = ReadonlyMap<ConversationId, NonNullable<Delegation['approvals']>>;

function delegateDetails(name: string, details: unknown, requests?: SpecialistRequests) {
  const conversationId = delegatedConversation(name, details);
  if (conversationId === undefined || !details || typeof details !== 'object' || !('title' in details) || typeof details.title !== 'string'
      || !('status' in details) || !['running', 'waiting', 'stopping', 'completed', 'failed', 'stopped'].includes(String(details.status))) return {};
  const artifacts = 'artifacts' in details && Array.isArray(details.artifacts) ? details.artifacts.flatMap(artifactRef) : [];
  const approvals = requests?.get(conversationId);
  return { delegation: {
    conversationId: String(conversationId), title: details.title, status: details.status as Delegation['status'], ...(artifacts.length && { artifacts }), ...(approvals?.length && { approvals })
  } };
}

// A rejected call's validation error repeats every argument it received. Publish calls keep the document out of the transcript view.
function withoutReceivedArguments(text: string) {
  const at = text.indexOf('\n\nReceived arguments:');
  return at < 0 ? text : text.slice(0, at) + (text.endsWith('\n</harness>') ? '\n</harness>' : '');
}

export function messageId(entry: EntryRecord, index: number) {
  return `${entry.id}.${index}`;
}

function chatMessage(entry: EntryRecord, message: Message, index: number): ChatMessage {
  const id = messageId(entry, index);
  if (message.role === 'user' && AttachmentMessage.is(entry)) {
    return { id, timestamp: message.timestamp, role: 'user', ...entry.data };
  }
  const base = { id, text: contentText(message.content), timestamp: message.timestamp };
  if (message.role === 'user' && RoutineMessage.is(entry)) return { ...base, role: 'user', routineName: entry.data.name, ...(entry.data.workspaceName && { workspaceName: entry.data.workspaceName }) };
  if (message.role === 'user' && ResumeMessage.is(entry)) return { ...base, role: 'user', text: resumeLabel };
  if (message.role === 'toolResult') {
    return { ...base, role: 'tool', callId: message.toolCallId, name: message.toolName, failed: message.isError,
      ...(message.toolName === readArtifactTool && !message.isError && { text: 'Read saved artifact source.' }),
      ...(message.toolName === publishArtifactTool && message.isError && { text: withoutReceivedArguments(base.text) }),
      ...delegateDetails(message.toolName, message.details) };
  }
  if (message.role !== 'assistant') return { ...base, role: entry.kind === 'pi.compaction' ? 'system' : 'user' };

  const calls = message.content.flatMap(block => block.type === 'toolCall'
    ? [{ id: block.id, name: block.name, arguments: JSON.stringify(block.name === publishArtifactTool
      ? { title: block.arguments.title, revises: block.arguments.revises } : block.arguments, null, 2) }] : []);
  const { searches, sources } = readSearchMetadata(message);
  return {
    ...base, role: 'assistant', calls, failed: message.stopReason === 'error' || message.stopReason === 'aborted',
    // Saved metadata keeps each search's last observed status. A search still
    // running when the stream ended or the host stopped was interrupted.
    ...(searches?.length && { searches: searches.map(search => search.status === 'running'
      ? { ...search, status: 'interrupted' as const } : search) }),
    ...(sources?.length && { sources })
  };
}

export function messages(entries: readonly EntryRecord[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  for (const entry of entries) {
    if (WorkspaceChange.is(entry)) result.push({ id: entry.id + '.0', role: 'system', workspaceChange: true, text: entry.data.text });
    const artifact = artifactMetadata(entry);
    if (artifact) result.push({ id: `${entry.id}.0`, role: 'tool', text: '', artifact });
    entry.model?.forEach((message, index) => {
      if (message.role !== 'system') result.push(chatMessage(entry, message, index));
    });
  }
  return result;
}

export type WorkspacePin = {
  project?: string; projectScope?: string; location?: WorkspaceChoice; workspaceRevision?: number;
};

export function checkWorkspaceRevision(meta: WorkspacePin, expected?: number) {
  if (expected !== undefined && expected !== (meta.workspaceRevision ?? 0)) {
    throw new RuntimeError(409, 'The workspace changed. Review the current workspace and try again.', 'workspace_revision_conflict');
  }
}

// Only the binding crosses a workspace change. Approval grants belong to the interactive chat.
export function workspacePin(meta: WorkspacePin): WorkspacePin {
  return { location: meta.location ?? 'none', ...(meta.project && { project: meta.project }),
    ...(meta.projectScope && { projectScope: meta.projectScope }), ...(meta.workspaceRevision && { workspaceRevision: meta.workspaceRevision }) };
}

/** `timeLimit` marks a deadline abort until the conversation's next run. */
export type Metadata = WorkspacePin & {
  /** Only interactive runs accept guidance from the web composer. */
  interactive?: boolean;
  /** An earlier workspace for a scheduled run, retained for recovery and resume. Never inherits YOLO. */
  routineWorkspace?: WorkspacePin;
  switchedSinceRun?: true;
  /** Last browser timezone supplied with an accepted message; absent for older clients. */
  timezone?: string;
  delegations?: Worker[];
  delegationWait?: { tasks: { task: TaskId; until: number }[]; start: number; until: number };
  title: string; archived: boolean; createdAt: number; deadline: number; yoloScope?: string; timeLimit?: true;
  /** Completed interactive exchanges, capped at five. Absent for fixed titles. */
  autoTitleTurns?: number;
  /** A bounded workspace operation currently using its own timeout. */
  toolTime?: { startedAt: number; limitMs: number };
  /** One final window for a reply already streaming when the deadline arrives. */
  replyGraceMs?: number;
  /** The run whose last provider request was reserved for a text response. */
  closeoutRun?: TaskId;
};
export const Chat = defineDoc<Metadata>({
  kind: 'pipal.chat', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ title: 'New conversation', archived: false, createdAt: 0, deadline: 0 }),
  checkpointWhen: () => true
});

// SQLite can resolve every page in the same event-loop turn. Yield once even for
// short scans (a search may backfill many small chats), then about every 5 ms.
export async function* readPages<T>(read: (cursor?: Cursor) => Promise<Page<T, Cursor>>, signal?: AbortSignal) {
  let cursor: Cursor | undefined;
  let yieldAt = 0;
  do {
    if (performance.now() >= yieldAt) {
      await setImmediate();
      yieldAt = performance.now() + 5;
    }
    signal?.throwIfAborted();
    const page = await read(cursor);
    yield page.items;
    cursor = page.next;
  } while (cursor);
}

/** Top-level conversations, newest first. Delegated children have an owner. */
export async function* topLevelPages(harness: Harness, signal?: AbortSignal) {
  const pages = readPages(cursor =>
    harness.commit(tx => tx.scanConversations({ order: 'descending' }, 100, cursor), BACKGROUND_CONTEXT), signal);
  for await (const items of pages) yield items.filter(row => !row.owner);
}

type WorkspaceStatus = Pick<ConversationSummary, 'location' | 'workspaceUnavailable' | 'yolo'>;

export function summary(id: ConversationId, meta: Metadata, agent: AgentState, workspace: WorkspaceStatus): ConversationSummary {
  const { title, project, archived, workspaceRevision, createdAt } = meta;
  const { model, thinkingLevel } = agent;
  // Keep the wire order. Lists serialize faster on Node 26 without conditional spreads.
  const row = Object.assign({ id: String(id), title }, project ? { project } : null,
    { archived, thinkingLevel: thinkingLevel ?? null });
  return Object.assign(row, workspace, workspaceRevision ? { workspaceRevision } : null,
    { model: model ? `${model.provider}/${model.modelId}` : '', createdAt });
}

export function resumableTask(meta: Metadata, live: LiveState) {
  if (live.run || meta.switchedSinceRun) return;
  if (!live.runFailure) return meta.closeoutRun;
  if (live.runFailure.reason === 'aborted' || live.runFailure.reason === 'turn_limit') return live.runFailure.taskId;
}

function retrySchedule(retry: { from: number; at: number; error: string }): RetrySchedule {
  return { from: retry.from, at: retry.at, reason: modelFailure(retry.error).reason };
}

export function snapshot(
  meta: Metadata, view: ConversationView, contextWindow: ConversationSnapshot['contextWindow'], workspace: WorkspaceStatus,
  approvals: ReadonlyMap<ToolSlot, WorkspaceApprovalRequest>, requests: SpecialistRequests,
  transcript = messages(view.entries)
): ConversationSnapshot {
  const live: LiveState = view.docs['pi.live'] ?? {};
  const input = meta.interactive && live.run?.inputs[0];
  const inbox = view.docs['pi.inbox'] as InboxState | undefined;
  // The deadline aborts a run as Stop does. The chat's marker tells the two apart.
  const failure = live.run ? undefined : live.runFailure;
  const reason = failure?.reason;
  const error = reason === 'aborted' ? meta.timeLimit && timeLimitError : reason?.replaceAll('_', ' ');
  const generation = live.run && live.generation;
  const compactionFailure = live.compactionFailure;
  const partial = live.generation?.message;
  const { searches } = readSearchMetadata(partial);
  const resumable = !view.conversation.owner && !meta.archived && resumableTask(meta, live);
  return {
    ...summary(view.conversation.id, meta, view.docs['pi.agent'] as AgentState, workspace),
    messages: transcript, before: view.before, contextWindow,
    status: live.run ? 'running' : error ? 'failed' : reason === 'aborted' ? 'stopped' : 'idle',
    ...(live.run && { runId: String(live.run.taskId) }),
    ...(input && { steering: { inputId: String(input), queued: (inbox?.items ?? []).flatMap(item =>
      item.mode === 'steer' && typeof item.content === 'string' ? [{ id: String(item.id), text: item.content }] : []) } }),
    ...(generation?.retry && { retry: { attempt: generation.attempt, ...retrySchedule(generation.retry) } }),
    ...(live.compactions?.length && { compactions: live.compactions.map(({ taskId, trigger, blocking, attempt, retry }) => ({
      taskId: String(taskId), trigger, blocking, attempt, ...(retry && { retry: retrySchedule(retry) })
    })) }),
    ...(compactionFailure && { lastCompactionFailure: { taskId: String(compactionFailure.taskId),
      trigger: compactionFailure.trigger, reason: modelFailure(compactionFailure.error).reason } }),
    ...(resumable && { resumableRunId: String(resumable) }),
    ...(meta.delegations?.length && { delegations: meta.delegations.map(task => {
      const approvals = task.stopping ? undefined : requests.get(task.child);
      return {
        conversationId: String(task.child), assignmentId: String(task.generation), title: task.title,
        status: task.stopping ? 'stopping' as const : approvals?.length ? 'waiting' as const : task.status,
        ...(task.artifacts?.length && { artifacts: task.artifacts }), ...(approvals?.length && { approvals })
      };
    }) }),
    partial: contentText(partial?.content ?? []),
    ...(searches?.length && { liveSearches: searches }),
    liveTools: (live.tools ?? []).map(tool => {
      const request = approvals.get(tool);
      return {
        callId: tool.callId, name: tool.name, status: tool.status, output: tool.name === readArtifactTool ? '' : tool.output ?? '',
        ...delegateDetails(tool.name, tool.details, requests), ...(request && { approval: request })
      };
    }),
    ...(error && { error }),
    ...(failure?.reason === 'model_error' && { failureReason: modelFailure(failure.detail).reason })
  };
}
