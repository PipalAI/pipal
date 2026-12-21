import type { Context } from '@earendil-works/chord/context';
import { defineDoc, type AgentState, type ConversationId, type SubmissionId, type TaskId, type ToolExecutionApi, type ToolRegistration, type Tx } from '@earendil-works/pi-durable';
import type { WebArtifactRef, WorkspaceChoice } from './contracts.ts';
import { RuntimeError } from './errors.ts';
import type { Worker } from './workers.ts';

export type WorkspacePin = {
  project?: string; projectScope?: string; location?: WorkspaceChoice; workspaceRevision?: number;
};

export function selectedModel(agent: AgentState, expected?: string) {
  const id = agent.model ? agent.model.provider + '/' + agent.model.modelId : '';
  if (expected !== undefined && id !== expected) {
    throw new RuntimeError(409, 'The model changed. Review the selected model and try again.', 'submission_conflict');
  }
  return id;
}

export function checkWorkspaceRevision(meta: WorkspacePin, expected?: number) {
  if (expected !== undefined && expected !== (meta.workspaceRevision ?? 0)) {
    throw new RuntimeError(409, 'The workspace changed. Review the current workspace and try again.', 'workspace_revision_conflict');
  }
}

// Only the binding crosses a workspace change. Approval grants belong to the interactive chat.
export function workspacePin({ location, project, projectScope, workspaceRevision }: WorkspacePin): WorkspacePin {
  return { ...(location && { location }), ...(project && { project }),
    ...(projectScope && { projectScope }), ...(workspaceRevision && { workspaceRevision }) };
}

// Initial chats hide tools that require a saved ID. Release just that group's
// declarations, keeping workspace grants and tools discovered through MCP.
export function revealControls(agent: AgentState, tools: readonly ToolRegistration[]) {
  const filter = agent.modelTools;
  if (!filter || Array.isArray(filter) || !filter.remove) return;
  const hidden = filter.remove;
  if (tools.every(tool => hidden.includes(tool.name))) {
    filter.remove = hidden.filter(name => !tools.some(tool => tool.name === name));
  }
}

export type InteractiveRun = {
  /** Up to four placed user inputs, excluding synthetic Resume messages. */
  inputs: SubmissionId[];
  /** First input of a continuation, whether Resume or a reply to a question. */
  continuationId?: SubmissionId;
  /** Live and queued inputs whose client can display question forms. */
  questionInputs?: SubmissionId[];
  /** First input of the current attempt, including a steer that started a new run. */
  questionRun?: SubmissionId;
  /** Check the latest tool result for a normal typed reply only after ask_user ran. */
  asked?: true;
  /** Original prompt excerpt while the assistant waits for preferences. */
  titlePrompt?: string;
  /** Recover the caption without reopening a large file-bearing entry after compaction. */
  attachment?: { id: SubmissionId; caption?: string; names?: string };
};

/** `timeLimit` marks a deadline abort until the conversation's next run. */
export type Metadata = WorkspacePin & {
  /** Only interactive runs accept guidance from the web composer. */
  interactive?: false | InteractiveRun;
  /** An earlier workspace for a scheduled run, retained for recovery and resume. Never inherits YOLO. */
  routineWorkspace?: WorkspacePin;
  switchedSinceRun?: true;
  /** Last browser timezone supplied with an accepted message; absent for older clients. */
  timezone?: string;
  delegations?: Worker[];
  /** Only specialists retain references for the supervisor. The entries own the files. */
  published?: WebArtifactRef[];
  delegationWait?: { tasks: { task: TaskId; until: number }[]; start: number; until: number };
  title: string; archived: boolean; createdAt: number; deadline: number; yoloScope?: string; timeLimit?: true;
  pinnedAt?: number;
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

// Pi forks can inherit our tools and hooks without belonging to Pipal. tx.doc would create a chat.
export async function requireToolChat(api: ToolExecutionApi, ctx: Context) {
  if (!await api.snapshot(Chat, api.conversationId, ctx)) throw new Error('This tool requires a Pipal chat.');
}

export const delegationTask = 'pipal.delegated-task';
export async function delegateParentId(tx: Tx, id: ConversationId) {
  const owner = (await tx.conversation(id))?.owner;
  if (owner && (await tx.task(owner.taskId))?.kind === delegationTask) return owner.conversationId;
}
