import { conversationHeartbeatMs, modelFailureReasons, thinkingLevels, workspaceLocations, type ConversationSnapshot } from '@pipal/core/contracts';
import { apiPath } from './api.ts';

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
const schedule = { at: retryTime, reason: failureReason };
const retry = optional(shape({ attempt, ...schedule }));
const compactionTask = { taskId: string, trigger: oneOf('threshold', 'overflow', 'manual') };
const compactions = optional(list(shape({ ...compactionTask, blocking: boolean, attempt, retry: optional(shape(schedule)) })));
const lastCompactionFailure = optional(shape({ ...compactionTask, reason: failureReason }));
const search = shape({
  id: string, status: oneOf('running', 'completed', 'failed', 'interrupted'), action: optional(string),
  query: optional(string), queries: optional(list(string)), url: optional(string), pattern: optional(string)
});
const approval = shape({
  taskId: string, park: index, arguments: string, hiddenCharacters: optional(flag), stale: optional(flag)
});
const artifact = shape({ id: string, conversationId: string, title: string, revises: optional(string) });
const delegation = shape({
  conversationId: string, profile: string, artifacts: optional(list(artifact)),
  approvals: optional(list(shape({ name: string, approval })))
});
const workerStatus = oneOf('running', 'failed', 'completed', 'stopped');
const messages = list(shape({
  id: string, text: string, role: oneOf('user', 'assistant', 'tool', 'system'),
  routineName: optional(string), timestamp: optional(Number.isFinite), name: optional(string), callId: optional(string), failed: optional(boolean),
  textFiles: optional(list(shape({ name: string, text: string }))),
  attachments: optional(list(shape({ id: string, name: string, mimeType: string, mode: optional(string) }))),
  calls: optional(list(shape({ id: string, name: string, arguments: string }))),
  searches: optional(list(search)), sources: optional(list(shape({ url: string, title: optional(string) }))),
  artifact: optional(artifact), delegation: optional(delegation)
}));
const liveTools = list(shape({
  name: string, callId: optional(string), status: string, output: string, approval: optional(approval), delegation: optional(delegation)
}));
const liveSearches = optional(list(search));
const thinkingLevel = oneOf(...thinkingLevels);
const workspaceChoice = optional(oneOf(...workspaceLocations, 'none'));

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
  function reset() {
    snapshot = undefined;
    revision = 0;
  }
  return {
    reset,
    receive(type: string, data: string): ConversationSnapshot | 'incompatible' | 'resync' {
      const invalidShape = () => type === 'snapshot' ? 'incompatible' as const : invalid();
      let frame: unknown;
      try { frame = JSON.parse(data); }
      catch { return invalidShape(); }
      if (!object(frame) || !index(frame.version)) return invalidShape();
      if (frame.version !== 1) return 'incompatible';
      if (type === 'resync') {
        reset();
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
      if (!object(next) || next.id !== id || typeof next.title !== 'string' || typeof next.archived !== 'boolean' ||
        typeof next.profile !== 'string' || typeof next.model !== 'string' || !Number.isFinite(next.createdAt) ||
        (next.thinkingLevel !== null && !thinkingLevel(next.thinkingLevel)) ||
        (next.before !== undefined && !index(next.before)) ||
        (next.error !== undefined && typeof next.error !== 'string') ||
        (next.runId !== undefined && typeof next.runId !== 'string') ||
        (next.resumableRunId !== undefined && typeof next.resumableRunId !== 'string') ||
        (next.worker !== undefined && (!object(next.worker) || !delegation(next.worker) || !workerStatus(next.worker.status))) ||
        (next.project !== undefined && typeof next.project !== 'string') || !workspaceChoice(next.location) ||
        (next.workspaceUnavailable !== undefined && next.workspaceUnavailable !== true) ||
        (next.yolo !== undefined && next.yolo !== true) ||
        !object(next.contextWindow) || !Number.isFinite(next.contextWindow.used) ||
        (next.contextWindow.limit !== null && !Number.isFinite(next.contextWindow.limit)) ||
        (next.contextWindow.source !== 'estimated' && next.contextWindow.source !== 'reported') ||
        typeof next.partial !== 'string' || typeof next.status !== 'string' ||
        !['idle', 'running', 'failed', 'stopped'].includes(next.status)) return invalidShape();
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
  reconnecting: () => void, incompatible: () => void) {
  let stream: EventSource | undefined;
  let retry: number | undefined;

  function close() {
    window.clearTimeout(retry);
    stream?.close();
    stream = undefined;
  }

  function stop() {
    close();
    document.removeEventListener('visibilitychange', visibilityChanged);
  }

  function visibilityChanged() {
    // The hidden tab stopped its watch. Its last activity may have ended before this new baseline.
    if (!document.hidden) reconnecting();
    connect();
  }

  function connect() {
    close();
    if (document.hidden) return;
    const source = stream = new EventSource(apiPath('conversations/' + id + '/events?delta=1'));
    const replica = conversationReplica(id);
    let hasSnapshot = false;
    let heard = performance.now();
    const timeout = 3 * conversationHeartbeatMs;
    function checkHeartbeat() {
      if (stream !== source) return;
      const remaining = heard + timeout - performance.now();
      if (remaining > 0) retry = window.setTimeout(checkHeartbeat, remaining);
      else resync();
    }
    retry = window.setTimeout(checkHeartbeat, timeout);
    source.addEventListener('ping', () => { if (hasSnapshot) heard = performance.now(); });
    function resync() {
      close();
      retry = window.setTimeout(connect, 3000);
      reconnecting();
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
        hasSnapshot = true;
        apply(snapshot);
      }
    }
    source.addEventListener('snapshot', receive);
    source.addEventListener('delta', receive);
    source.addEventListener('resync', receive);
    source.onerror = () => {
      if (stream !== source) return;
      hasSnapshot = false;
      replica.reset();
      // EventSource retries a broken stream itself, but a non-200 reply closes it.
      if (source.readyState === EventSource.CLOSED) return resync();
      reconnecting();
    };
  }

  document.addEventListener('visibilitychange', visibilityChanged);
  connect();
  return stop;
}
