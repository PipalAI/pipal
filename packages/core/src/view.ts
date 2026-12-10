import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AgentState, ConversationId, ConversationView, Cursor, EntryRecord, Harness, LiveState, ToolSlot } from '@earendil-works/pi-durable';
import { defineDoc, defineEntry } from '@earendil-works/pi-durable';
import type { Message } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import type {
  AttachmentInfo, ChatMessage, ConversationSnapshot, ConversationSummary, Delegation, ModelFailureReason, RetrySchedule,
  TextFile, WebArtifactRef, WorkspaceApprovalRequest, WorkspaceChoice
} from './contracts.ts';
import type { Worker } from './workers.ts';
import type { TaskId } from '@earendil-works/pi-durable';
import { timeLimitError } from './contracts.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { publishArtifactTool, readArtifactTool, artifactMetadata } from './web-artifacts.ts';

export const AttachmentMessage = defineEntry<{ text: string; attachments: AttachmentInfo[]; textFiles?: TextFile[] }>('pipal.attachment-message');
export const RoutineMessage = defineEntry<{ routineId: string; name: string; scheduledAt: number }>('pipal.routine-message');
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

/** The workspace requests that the specialists of a chat's sleeping delegate calls wait on, by specialist conversation. */
export type SpecialistRequests = ReadonlyMap<ConversationId, NonNullable<Delegation['approvals']>>;

function delegateDetails(name: string, details: unknown, requests?: SpecialistRequests) {
  const conversationId = delegatedConversation(name, details);
  if (conversationId === undefined || !details || typeof details !== 'object' || !('title' in details) || typeof details.title !== 'string'
      || !('status' in details) || !['running', 'waiting', 'completed', 'failed', 'stopped'].includes(String(details.status))) return {};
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

function chatMessage(entry: EntryRecord, message: Message, index: number): ChatMessage {
  const id = `${entry.id}.${index}`;
  if (message.role === 'user' && AttachmentMessage.is(entry)) {
    return { id, timestamp: message.timestamp, role: 'user', ...entry.data };
  }
  const base = { id, text: contentText(message.content), timestamp: message.timestamp };
  if (message.role === 'user' && RoutineMessage.is(entry)) return { ...base, role: 'user', routineName: entry.data.name };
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
    const artifact = artifactMetadata(entry);
    if (artifact) result.push({ id: `${entry.id}.0`, role: 'tool', text: '', artifact });
    entry.model?.forEach((message, index) => {
      if (message.role !== 'system') result.push(chatMessage(entry, message, index));
    });
  }
  return result;
}

/**
 * `timeLimit` records that the run deadline aborted the chat's newest run, also when it ended a specialist with the
 * chat that delegated. The chat's next accepted message clears it.
 */
export type Metadata = {
  project?: string; projectScope?: string; location?: WorkspaceChoice;
  /** Last browser timezone supplied with an accepted message; absent for older clients. */
  timezone?: string;
  delegations?: Worker[];
  delegationWait?: { tasks: { task: TaskId; until: number }[]; start: number; until: number };
  title: string; archived: boolean; createdAt: number; deadline: number; yoloScope?: string; timeLimit?: true;
  /** A bounded workspace operation currently using its own timeout on this top-level run. */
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

/** Top-level conversations, newest first. Delegated children have an owner. */
export async function* topLevelConversations(harness: Harness) {
  let cursor: Cursor | undefined;
  do {
    const page = await harness.commit(tx => tx.scanConversations({ order: 'descending' }, 100, cursor), BACKGROUND_CONTEXT);
    for (const { id, owner } of page.items) if (!owner) yield id;
    cursor = page.next;
  } while (cursor);
}

type WorkspaceStatus = Pick<ConversationSummary, 'location' | 'workspaceUnavailable' | 'yolo'>;

export function summary(id: ConversationId, meta: Metadata, agent: AgentState, workspace: WorkspaceStatus): ConversationSummary {
  return {
    id: String(id), title: meta.title, ...(meta.project && { project: meta.project }), archived: meta.archived,
    thinkingLevel: agent.thinkingLevel ?? null,
    ...workspace,
    model: agent.model ? `${agent.model.provider}/${agent.model.modelId}` : '', createdAt: meta.createdAt
  };
}

export function resumableTask(meta: Metadata, live: LiveState) {
  if (live.run) return;
  if (!live.runFailure) return meta.closeoutRun;
  if (live.runFailure.reason === 'aborted' || live.runFailure.reason === 'turn_limit') return live.runFailure.taskId;
}

// Pi's diagnostic can include the request, headers or provider response body. Only return a fixed category.
function publicFailureReason(detail = ''): ModelFailureReason {
  const text = detail.slice(0, 4096).replace(/^Summarization failed: /, '');
  const status = /^(?:HTTP\s+|[\w -]+ API error \()?(\d{3})\b/i.exec(text)?.[1];
  if (/^Compaction failed:|^Compaction was aborted$/.test(text)) return 'compaction';
  if (/^Summarization (?:hit the token limit|attempted to call a tool|produced no text)/.test(text)) return 'incomplete_summary';
  if (/^The host stopped while |^Compaction was interrupted /.test(text)) return 'interrupted';
  if (/insufficient_quota|quota exceeded|billing limit/i.test(text)) return 'quota';
  if (status === '401' || /invalid[_ ]api[_ ]key/i.test(text)) return 'authentication';
  if (status === '429' || /rate[_ -]?limit|too many requests/i.test(text)) return 'rate_limit';
  if (/context[_ ]length[_ ]exceeded|exceeds the context window|prompt (?:is )?too long/i.test(text)) return 'context_limit';
  if (status?.startsWith('5') || /overloaded|service unavailable|connection error|fetch failed/i.test(text)) return 'unavailable';
  return 'unknown';
}

function retrySchedule(retry: { from: number; at: number; error: string }): RetrySchedule {
  return { from: retry.from, at: retry.at, reason: publicFailureReason(retry.error) };
}

export function snapshot(
  meta: Metadata, view: ConversationView, contextWindow: ConversationSnapshot['contextWindow'], workspace: WorkspaceStatus,
  approvals: ReadonlyMap<ToolSlot, WorkspaceApprovalRequest>, requests: SpecialistRequests,
  transcript = messages(view.entries)
): ConversationSnapshot {
  const live: LiveState = view.docs['pi.live'] ?? {};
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
    ...(generation?.retry && { retry: { attempt: generation.attempt, ...retrySchedule(generation.retry) } }),
    ...(live.compactions?.length && { compactions: live.compactions.map(({ taskId, trigger, blocking, attempt, retry }) => ({
      taskId: String(taskId), trigger, blocking, attempt, ...(retry && { retry: retrySchedule(retry) })
    })) }),
    ...(compactionFailure && { lastCompactionFailure: { taskId: String(compactionFailure.taskId),
      trigger: compactionFailure.trigger, reason: publicFailureReason(compactionFailure.error) } }),
    ...(resumable && { resumableRunId: String(resumable) }),
    ...(meta.delegations?.length && { delegations: meta.delegations.map(task => ({
      conversationId: String(task.child), title: task.title, status: task.status === 'running' && requests.get(task.child)?.length ? 'waiting' as const : task.status,
      ...(task.artifacts?.length && { artifacts: task.artifacts }), ...(requests.get(task.child)?.length && { approvals: requests.get(task.child) })
    })) }),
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
    ...(failure?.reason === 'model_error' && { failureReason: publicFailureReason(failure.detail) })
  };
}
