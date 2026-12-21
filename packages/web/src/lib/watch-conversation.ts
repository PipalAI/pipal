import { conversationHeartbeatMs, modelFailureReasons, thinkingLevels, workspaceLocations, type ConversationSnapshot } from '@pipal/core/contracts';
import { createContext } from 'svelte';
import { apiPath } from './api.ts';

// An approval can appear in the parent chat or in an expanded delegate's own stream.
export const [getConversationResync, setConversationResync] = createContext<() => void>();

// Give the stream time to deliver an accepted action before requesting a fresh baseline.
export function onMissingUpdate(refresh?: () => void, pending?: () => boolean) {
  if (!refresh || (pending && !pending())) return;
  const timer = window.setTimeout(() => { if (!pending || pending()) refresh(); }, 1000);
  return () => window.clearTimeout(timer);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never {
  throw new Error('Invalid conversation event.');
}

function freeze(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function index(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

type Check = (value: unknown) => boolean;
const string: Check = value => typeof value === 'string';
const boolean: Check = value => typeof value === 'boolean';
const flag: Check = value => value === true;
const optional = (check: Check): Check => value => value === undefined || check(value);
const nullable = (check: Check): Check => value => value === null || check(value);
const oneOf = (...choices: string[]): Check => value => typeof value === 'string' && choices.includes(value);

// A delta copies only its edited paths. Already validated immutable subtrees
// keep their identity, including messages retained by a window slice.
function checked<T extends object>(isType: (value: unknown) => value is T, check: (value: T) => boolean): Check {
  const valid = new WeakSet<T>();
  return value => {
    if (!isType(value)) return false;
    if (valid.has(value)) return true;
    if (!check(value)) return false;
    if (Object.isFrozen(value)) valid.add(value);
    return true;
  };
}

function shape(fields: Record<string, Check>) {
  const entries = Object.entries(fields);
  return checked(object, value => entries.every(([key, check]) => check(value[key])));
}

const list = (item: Check) => checked(Array.isArray, values => values.every(item));
const failureReason = oneOf(...Object.keys(modelFailureReasons));
const attempt: Check = value => index(value) && value > 0;
const retryTime: Check = value => index(value) && Number.isFinite(new Date(value).getTime());
const schedule = { from: retryTime, at: retryTime, reason: failureReason };
const retry = optional(shape({ attempt, ...schedule }));
const compactionTask = { taskId: string, trigger: oneOf('threshold', 'overflow', 'manual') };
const compactions = optional(list(shape({ ...compactionTask, blocking: boolean, attempt, retry: optional(shape(schedule)) })));
const lastCompactionFailure = optional(shape({ ...compactionTask, reason: failureReason }));
const search = shape({
  id: string, status: oneOf('running', 'completed', 'failed', 'interrupted'), action: optional(string),
  query: optional(string), queries: optional(list(string)), url: optional(string), pattern: optional(string)
});
const approval = shape({
  taskId: string, location: optional(oneOf(...workspaceLocations, 'none')), workspaceName: optional(string),
  park: index, arguments: string, hiddenCharacters: optional(flag), stale: optional(flag)
});
const artifact = shape({ id: string, conversationId: string, title: string, revises: optional(string) });
const delegationFields = {
  conversationId: string, title: string, status: oneOf('running', 'waiting', 'stopping', 'failed', 'completed', 'stopped'), artifacts: optional(list(artifact)),
  approvals: optional(list(shape({ name: string, approval })))
};
const delegation = shape(delegationFields);
const assignment = shape({ ...delegationFields, assignmentId: string });
const textFile = shape({ name: string, text: string });
const upload = shape({ id: string, name: string, mimeType: string, mode: optional(string) });
const messages = list(shape({
  id: string, text: string, role: oneOf('user', 'assistant', 'tool', 'system'),
  workspaceChange: optional(flag), routineName: optional(string), workspaceName: optional(string), timestamp: optional(Number.isFinite), name: optional(string), callId: optional(string), failed: optional(boolean), outputLimited: optional(flag),
  attachments: optional(list(file => object(file) && 'text' in file ? textFile(file) : upload(file))),
  questions: optional(list(shape({ question: string, options: list(shape({ label: string, description: string })) }))),
  calls: optional(list(shape({ id: string, name: string, arguments: string }))),
  searches: optional(list(search)), sources: optional(list(shape({ url: string, title: optional(string) }))),
  artifact: optional(artifact), delegation: optional(delegation)
}));
const liveTools = list(shape({
  name: string, callId: optional(string), status: string, output: string, approval: optional(approval)
}));
const liveSearches = optional(list(search));
const summaryFields = {
  title: string, archived: boolean, pinnedAt: optional(index), model: string, createdAt: Number.isFinite,
  thinkingLevel: nullable(oneOf(...thinkingLevels)),
  project: optional(string), location: optional(oneOf(...workspaceLocations, 'none')),
  workspaceRevision: optional(index), workspaceUnavailable: optional(flag), yolo: optional(flag)
};
export const validSummary = shape(summaryFields);
const snapshotHeader = shape({
  ...summaryFields, before: optional(index), error: optional(string),
  runId: optional(string), pendingQuestionId: optional(string), resumableRunId: optional(string), delegations: optional(list(assignment)),
  steering: optional(shape({ inputId: string, queued: list(shape({ id: string, text: string })) })),
  contextWindow: shape({ used: Number.isFinite, limit: nullable(Number.isFinite), source: oneOf('estimated', 'reported') }),
  partial: string, status: oneOf('idle', 'running', 'failed', 'stopped')
});

// Copy only the containers on the edited path. A bad edit cannot change a previously published view.
function edit(value: unknown, path: unknown[], at: number, op: unknown[]): unknown {
  if (at === path.length) {
    if (op[0] === 'set' && op.length === 3) return freeze(op[2]);
    const [, , start, end, tail] = op;
    if (op[0] !== 'slice' || op.length !== 5 || !index(start) || !index(end) || start > end) return invalid();
    if (typeof value === 'string' && typeof tail === 'string' && end <= value.length) {
      return value.slice(start, end) + tail;
    }
    if (Array.isArray(value) && Array.isArray(tail) && end <= value.length) {
      return Object.freeze(value.slice(start, end).concat(tail.map(freeze)));
    }
    return invalid();
  }
  const key = path[at];
  if (Array.isArray(value) && index(key) && key < value.length) {
    const next = value.slice();
    next[key] = edit(value[key], path, at + 1, op);
    return Object.freeze(next);
  }
  if (!object(value) || typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key)) return invalid();
  const present = Object.hasOwn(value, key);
  const next = { ...value };
  if (at + 1 === path.length && op[0] === 'delete' && op.length === 2 && present) delete next[key];
  else {
    if (!present && !(at + 1 === path.length && op[0] === 'set')) return invalid();
    next[key] = edit(present ? value[key] : undefined, path, at + 1, op);
  }
  return Object.freeze(next);
}

/** A connection owns an immutable replica. A full snapshot starts a new revision sequence. */
export function conversationReplica(id: string) {
  let snapshot: ConversationSnapshot | undefined;
  let revision = 0;
  return {
    get hasSnapshot() { return snapshot !== undefined; },
    receive(type: string, data: string): ConversationSnapshot | 'incompatible' | 'resync' {
      const invalidShape = () => type === 'snapshot' ? 'incompatible' as const : invalid();
      let frame: unknown;
      try { frame = JSON.parse(data); }
      catch { return invalidShape(); }
      if (!object(frame) || !index(frame.version)) return invalidShape();
      if (frame.version !== 1) return 'incompatible';
      if (type === 'resync') {
        snapshot = undefined;
        return 'resync';
      }
      let next: unknown = frame.snapshot;
      if (type === 'delta') {
        if (!snapshot || frame.revision !== revision + 1 || !Array.isArray(frame.edits) || !frame.edits.length) return invalid();
        next = snapshot;
        for (const op of frame.edits) {
          if (!Array.isArray(op) || !Array.isArray(op[1]) || !op[1].length) return invalid();
          next = edit(next, op[1], 0, op);
        }
      } else if (type !== 'snapshot') return invalid();
      if (!object(next) || next.id !== id || !snapshotHeader(next)) return invalidShape();
      freeze(next);
      if (!messages(next.messages) || !liveTools(next.liveTools) || !liveSearches(next.liveSearches)) return invalidShape();
      if (!retry(next.retry) || (next.retry !== undefined && next.status !== 'running') ||
        !compactions(next.compactions) || !lastCompactionFailure(next.lastCompactionFailure) ||
        (next.failureReason !== undefined && (next.status !== 'failed' || !failureReason(next.failureReason)))) return invalidShape();
      snapshot = next as unknown as ConversationSnapshot;
      revision = type === 'delta' ? revision + 1 : 0;
      return snapshot;
    }
  };
}

export function watchConversation(id: string, apply: (snapshot: ConversationSnapshot) => void,
  reconnecting: () => void, incompatible: () => void, refresh?: () => void) {
  let stream: EventSource | undefined;
  let retry: number | undefined;
  let lastFailure = -Infinity;
  // One recovery spans all failed attempts until a fresh snapshot arrives.
  let recovery: { notice?: number; requested?: boolean } | undefined;

  function close() {
    window.clearTimeout(retry);
    stream?.close();
    stream = undefined;
  }

  function finishRecovery() {
    window.clearTimeout(recovery?.notice);
    recovery = undefined;
  }

  function stop() {
    close();
    finishRecovery();
    document.removeEventListener('visibilitychange', visibilityChanged);
  }

  function visibilityChanged() {
    if (document.hidden) {
      close();
      finishRecovery();
    } else reconnect();
  }

  function reconnect(delay = 0, requested = false) {
    close();
    // A tab resume or brief interruption often recovers before it needs a visible status.
    if (!recovery) {
      recovery = {};
      recovery.notice = window.setTimeout(() => {
        if (!recovery) return;
        recovery.notice = undefined;
        reconnecting();
        refresh?.();
      }, 750);
    } else if (recovery.notice === undefined) refresh?.();
    if (requested) recovery.requested = true;
    if (delay) retry = window.setTimeout(connect, delay);
    else connect();
  }

  function connect() {
    if (document.hidden) return;
    const source = stream = new EventSource(apiPath('conversations/' + id + '/events?delta=1'));
    const replica = conversationReplica(id);
    let heard = performance.now();
    const timeout = 3 * conversationHeartbeatMs;
    function checkHeartbeat() {
      if (stream !== source) return;
      const remaining = heard + timeout - performance.now();
      if (remaining > 0) retry = window.setTimeout(checkHeartbeat, remaining);
      else resync();
    }
    retry = window.setTimeout(checkHeartbeat, timeout);
    source.addEventListener('ping', () => { if (replica.hasSnapshot) heard = performance.now(); });
    function resync() {
      if (stream !== source) return;
      // Replace a broken EventSource immediately. Even a stream that sends a
      // valid snapshot can close right away, so space out repeated failures.
      const now = performance.now();
      const delay = now - lastFailure < conversationHeartbeatMs ? 3000 : 0;
      lastFailure = now;
      reconnect(delay);
    }
    function receive(event: MessageEvent<string>) {
      if (stream !== source) return;
      heard = performance.now();
      let snapshot: ReturnType<typeof replica.receive>;
      try { snapshot = replica.receive(event.type, event.data); }
      catch { resync(); return; }
      if (snapshot === 'incompatible') {
        stop();
        incompatible();
      } else if (snapshot === 'resync') resync();
      else {
        if (recovery) {
          finishRecovery();
          refresh?.();
        }
        apply(snapshot);
      }
    }
    source.addEventListener('snapshot', receive);
    source.addEventListener('delta', receive);
    source.addEventListener('resync', receive);
    source.onerror = resync;
  }

  document.addEventListener('visibilitychange', visibilityChanged);
  connect();
  return Object.assign(stop, {
    // On tab resume either the first snapshot or the 750 ms notice refreshes the workspace.
    refreshPending: () => document.hidden || recovery?.notice !== undefined,
    resync() {
      // Even a tab's freshly opened connection can hang before its baseline.
      // Allow one replacement for an accepted action, without bypassing a pending retry.
      if (stream && !document.hidden && !recovery?.requested) reconnect(0, true);
    }
  });
}
