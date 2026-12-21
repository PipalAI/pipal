// These JSON types are shared with the browser. Provider and runtime objects stay server-side.
export const hostedSearchExtensionName = 'pipal.web-search';
export const questionExtensionName = 'pipal.questions';
export const questionTool = 'ask_user';
export const publicWebSearchTool = 'search_public_web';
export const messageLimit = 32_768;
export const conversationHeartbeatMs = 15_000;
export const searchQueryLimit = 256;
export const defaultDevelopmentProject = 'pipal-scratch';
export const workspaceLocations = ['local', 'ssh', 'docker'] as const;
export type WorkspaceLocation = typeof workspaceLocations[number];
export type WorkspaceChoice = WorkspaceLocation | 'none';
export const workspaceLocationLabels = { local: 'This machine', ssh: 'SSH machine', docker: 'Docker' } as const;

export function workspaceName(location: WorkspaceChoice, project?: string) {
  const name = location === 'none' ? 'No workspace' : workspaceLocationLabels[location];
  return project ? name + ' · ' + project : name;
}

export interface WorkspacePreferences {
  revision: number;
  enabled: WorkspaceLocation[];
  defaultLocation: WorkspaceLocation | null;
  defaultYolo?: boolean;
}
export function sameWorkspaceSelection(saved: WorkspacePreferences, next: Omit<WorkspacePreferences, 'revision'>) {
  return saved.defaultLocation === next.defaultLocation && saved.enabled.length === next.enabled.length
    && next.enabled.every(id => saved.enabled.includes(id));
}
export interface WorkspaceSettings extends WorkspacePreferences {
  locations: { id: WorkspaceLocation; account?: string; host?: string; directory?: string; setup?: string; error?: string }[];
}
export interface WorkspaceLocationInfo {
  id: WorkspaceLocation;
  projects?: string[];
  canCreateProjects?: true;
  unavailable?: true;
}
export const developmentProjectName = /^[a-zA-Z0-9](?:[a-zA-Z0-9 _-]{0,62}[a-zA-Z0-9_-])?$/;
export const attachmentCount = 4;
export const uploadLimit = 10 * 1024 * 1024;
export const attachmentBatchLimit = 20 * 1024 * 1024;

export type ApiErrorCode = 'routine_revision_conflict' | 'workspace_revision_conflict' | 'submission_conflict';
export const timeLimitError = 'time limit reached';

export type TextFile = { name: string; text: string };
/** Upload IDs and inline files stay in the order selected by the user. */
export type AttachmentInput = string | TextFile;
export type MessageAttachment = AttachmentInfo | TextFile;
export const questionAnswerLimit = 2048;
export type QuestionReply = { questionId: string; answers: (number | string)[] };
export type UserQuestion = {
  question: string;
  options: { label: string; description: string }[];
};

export type RoutineSchedule =
  | { kind: 'once'; localTime: string; timezone: string }
  | { kind: 'cron'; expression: string; timezone: string };
export const serviceNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,254}$/;
export type RoutineCondition = { kind: 'service'; name: string; scope?: 'system' | 'user' };
export type RoutineCheck = { checkedAt: number; status: 'active' | 'inactive' | 'unavailable' };
export type RoutineInput = { name: string; prompt: string; schedule: RoutineSchedule; condition?: RoutineCondition };
export type RoutineRun = {
  scheduledAt: number;
  /** 'waiting' while the run waits for a workspace decision. A run that reached its time limit is 'failed'. */
  status: 'running' | 'waiting' | 'completed' | 'stopped' | 'failed';
  reason?: string;
  failureReason?: ModelFailureReason;
  messageId?: string;
};
export type Routine = RoutineInput & {
  workspaceName?: string;
  id: string;
  /** Send this with any change or deletion so a concurrent edit is refused. */
  revision: number;
  state: 'active' | 'paused' | 'finished';
  /** For a conditional routine this is the next check. */
  nextRunAt: number | null;
  lastCheck?: RoutineCheck;
  lastRun: RoutineRun | null;
};
export type RoutineGroup = {
  conversationId: string; title: string; archived: boolean; routines: Routine[];
};

// Temporal silently maps second 60 to 59. A reminder must keep the exact time requested.
export const localTimePattern = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::([0-5]\d)(?:\.(\d{1,3}))?)?$/;

// Browsers omit zero seconds and trailing fractional zeros from datetime-local values.
function localTimeKey(time: string) {
  return time.replace(localTimePattern, (_, minute, second = '00', fraction = '') =>
    minute + ':' + second + '.' + fraction.padEnd(3, '0'));
}

/** Whether two schedules name the same times in the same timezone. */
export function sameSchedule(a: RoutineSchedule, b: RoutineSchedule) {
  if (a.timezone !== b.timezone) return false;
  if (a.kind === 'cron') return b.kind === 'cron' && a.expression === b.expression;
  return b.kind === 'once' && (a.localTime === b.localTime || localTimeKey(a.localTime) === localTimeKey(b.localTime));
}

export function sameRoutineCondition(a?: RoutineCondition, b?: RoutineCondition) {
  return a?.kind === b?.kind && a?.name === b?.name && (a?.scope ?? 'system') === (b?.scope ?? 'system');
}

// The text limit, transcript search and clipboard include only inline files.
export function formatMessageText(text: string, attachments: readonly (string | { name: string; text?: string })[] = []) {
  for (const file of attachments) {
    if (typeof file !== 'string' && file.text !== undefined) {
      text += (text ? '\n\n' : '') + 'File: ' + file.name + '\n' + file.text;
    }
  }
  return text;
}

export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = typeof thinkingLevels[number];

/** Keep unattended work off interactive subscriptions. */
export function requiresInteractiveSession(provider?: string) {
  return provider === 'opencode-go';
}

export type GoUsage = Record<'rolling' | 'weekly' | 'monthly', { percent: number; limited: boolean; resetsAt: number }>;

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
  supportsImages: boolean;
  thinkingLevels: ThinkingLevel[];
}
export interface AgentInfo {
  model: string;
  thinkingLevel?: ThinkingLevel;
  routineServiceChecks?: true;
  workspace?: true;
  locations?: WorkspaceLocationInfo[];
  defaultLocation?: WorkspaceLocation | null;
  defaultYolo?: true;
  projects?: string[];
  canCreateProjects?: true;
}
export interface AgentConfig {
  instructions: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  maxTurns?: number;
}
export interface ConversationSummary {
  id: string;
  title: string;
  archived: boolean;
  pinnedAt?: number;
  model: string;
  thinkingLevel: ThinkingLevel | null;
  createdAt: number;
  project?: string;
  location?: WorkspaceChoice;
  workspaceRevision?: number;
  workspaceUnavailable?: true;
  yolo?: true;
}
export interface ConversationSearchResult extends ConversationSummary {
  snippet: string | null;
  /** The public message that supplied the snippet. Absent for title-only matches. */
  messageId?: string;
}
export interface WebSearchActivity {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  action?: string;
  query?: string;
  queries?: string[];
  url?: string;
  pattern?: string;
}

export function isCitationUrl(url: string) {
  if (!/^https?:\/\//i.test(url) || /[\s\p{Cc}\p{Cf}\p{Cs}<>"\\]/u.test(url)) return false;
  const parsed = URL.parse(url);
  return parsed !== null && !parsed.username && !parsed.password;
}

export interface WebSource {
  url: string;
  title?: string;
}
export interface HostedSearchMetadata {
  searches?: WebSearchActivity[];
  sources?: WebSource[];
}
export interface Delegation {
  conversationId: string;
  /** Only the current assignment from the parent's snapshot can be cancelled. */
  assignmentId?: string;
  title: string;
  status: 'running' | 'waiting' | 'stopping' | 'completed' | 'failed' | 'stopped';
  /** Artifacts the specialist published, on the parent's completed delegate result. */
  artifacts?: WebArtifactRef[];
  /** On the parent's live delegate call: the workspace actions the specialist waits on, which belong to its conversation. */
  approvals?: { name: string; approval: WorkspaceApprovalRequest }[];
}
/** A workspace action waiting for the user's decision in the conversation that owns `taskId`. */
export interface WorkspaceApprovalRequest {
  /** The action's execution location, which may differ from the chat's current selection. */
  location?: WorkspaceChoice;
  workspaceName?: string;
  taskId: string;
  /** Which request of the task this is. A decision names it, so a request the user has not seen is never decided. */
  park: number;
  /** Tool arguments as JSON text, with invisible and direction-changing characters shown as \u escapes. */
  arguments: string;
  /** The arguments contained characters that were escaped for display. */
  hiddenCharacters?: true;
  /** Requested under a previous workspace or grant. Deny ends it; approving asks again under the current workspace. */
  stale?: true;
}
export type WebArtifactRef = {
  /** Omitted on the original HTML artifact cards. */
  kind?: 'file';
  id: string;
  conversationId: string;
  title: string;
  revises?: string;
};
export type AttachmentInfo = {
  id: string;
  name: string;
  mimeType: string;
  mode?: string;
};
export interface ChatMessage extends HostedSearchMetadata {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  workspaceChange?: true;
  routineName?: string;
  workspaceName?: string;
  attachments?: MessageAttachment[];
  questions?: UserQuestion[];
  timestamp?: number;
  name?: string;
  /** Provider call ID on a tool result. Match within the assistant's tool round. */
  callId?: string;
  delegation?: Delegation;
  artifact?: WebArtifactRef;
  calls?: { id: string; name: string; arguments: string }[];
  /** The model hit its output limit. Pi skipped every tool call in this message. */
  outputLimited?: true;
  failed?: boolean;
}
/** Only these categories can describe provider or summarizer diagnostics in chat. */
export const modelFailureReasons = {
  rate_limit: 'The provider received too many requests.',
  quota: 'The provider’s usage limit was reached.',
  authentication: 'The provider rejected the credentials.',
  chatgpt_reconnect: 'Reconnect ChatGPT in Settings to restore access.',
  chatgpt_refresh: 'The ChatGPT connection could not be refreshed. Try again, or reconnect ChatGPT in Settings.',
  conversation_state: 'The provider rejected saved reasoning data in this chat.',
  request_rejected: 'The provider rejected this request.',
  unavailable: 'The provider is unavailable.',
  context_limit: 'The conversation is too long for this model.',
  interrupted: 'The request was interrupted.',
  compaction: 'Earlier messages could not be summarized.',
  incomplete_summary: 'The model did not return a complete summary.',
  unknown: 'The request failed.'
} as const;
export type ModelFailureReason = keyof typeof modelFailureReasons;
export type RetrySchedule = { from: number; at: number; reason: ModelFailureReason };
export type CompactionTrigger = 'threshold' | 'overflow' | 'manual';
export type ChatCompaction = {
  taskId: string; trigger: CompactionTrigger; blocking: boolean; attempt: number; retry?: RetrySchedule;
};
export interface ConversationSnapshot extends ConversationSummary {
  contextWindow: { used: number; limit: number | null; source: 'reported' | 'estimated' };
  messages: ChatMessage[];
  status: 'idle' | 'running' | 'failed' | 'stopped';
  runId?: string;
  pendingQuestionId?: string;
  /** The first input stays stable across the run's tool rounds. */
  steering?: { inputId: string; queued: { id: string; text: string }[] };
  /** Present during generation backoff. attempt is the 1-based attempt that failed. from and at are Unix ms: when the wait was scheduled, and when the next try is due. */
  retry?: RetrySchedule & { attempt: number };
  compactions?: ChatCompaction[];
  /** Historical until a summary succeeds. Pi does not retain whether this failed task blocked a run. */
  lastCompactionFailure?: { taskId: string; trigger: CompactionTrigger; reason: ModelFailureReason };
  /** The interrupted run a top-level chat can resume. Used to deduplicate retries and reject stale requests. */
  resumableRunId?: string;
  delegations?: (Delegation & { assignmentId: string })[];
  partial: string;
  liveSearches?: WebSearchActivity[];
  liveTools: {
    callId?: string; name: string; status: string; output: string;
    approval?: WorkspaceApprovalRequest;
  }[];
  error?: string;
  /** A public category for the current terminal model error. */
  failureReason?: ModelFailureReason;
  before?: number;
}
type SessionUsage = { input: number; cached: number; cacheWrite: number; output: number; cost: number };
export interface SessionInfo {
  id: string;
  storage: string;
  messages: { total: number; user: number; assistant: number; toolCalls: number; toolResults: number };
  timing: { modelMs: number | null; toolMs: number | null };
  tokens: { input: number; cached: number; uncached: number; output: number; total: number };
  cost: number;
  specialists?: { count: number; tokens: number; cost: number };
  models: (SessionUsage & { model: string })[];
  tools?: (SessionUsage & { tool: string })[];
  cacheRebilled: { tokens: number; misses: number; cost: number | null };
}
export interface ConversationInput {
  title?: string;
  autoTitle?: boolean;
  model?: string;
  thinkingLevel?: ThinkingLevel | null;
  project?: string;
  location?: WorkspaceChoice;
  yolo?: boolean;
}
export interface ConversationPatch extends Omit<ConversationInput, 'autoTitle'> {
  archived?: boolean;
  pinned?: boolean;
  expectedModel?: string;
  workspaceRevision?: number;
}

// Format characters (bidi controls, zero-width characters), line and paragraph separators,
// non-ASCII whitespace, and controls other than newline and tab.
const hiddenCharacters = /[\p{Cf}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]|[^\P{Cc}\n\t]/gu;

/**
 * JSON text with the characters that can hide or reorder what a reader sees replaced by \u escapes.
 * They occur only inside JSON strings, so the text keeps its meaning.
 */
export function visibleArguments(text: string) {
  const shown = text.replace(hiddenCharacters, character =>
    character.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
  return { arguments: shown, ...(shown !== text && { hiddenCharacters: true as const }) };
}
