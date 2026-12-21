import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { createRuntime, type ConversationSnapshot, type PipalRuntime } from '@pipal/core';
import { conversationHeartbeatMs } from '@pipal/core/contracts';
import { webArtifactsExtension } from '@pipal/core/web-artifacts';
import { createApp } from '../packages/server/src/app.ts';
import { sessionSeconds } from '../packages/server/src/auth.ts';
import { conversationReplica, watchConversation } from '../packages/web/src/lib/watch-conversation.ts';

// The root test project type-checks the browser subscriber without Vite's client types.
declare global {
  interface ImportMetaEnv { readonly BASE_URL: string }
  interface ImportMeta { readonly env: ImportMetaEnv }
}

const origin = 'https://pipal.example';
const token = 'test-only-token';
const first: ConversationSnapshot = {
  id: '1', title: 'Delta', archived: false, model: 'faux/faux-1', thinkingLevel: null, createdAt: 0,
  contextWindow: { used: 0, limit: null, source: 'estimated' }, status: 'idle', partial: '', liveTools: [],
  messages: [{ id: '1.0', role: 'user', text: 'Starting message' }, { id: '2.0', role: 'assistant', text: 'Reply' }]
};
let dir: string | undefined;
let runtime: PipalRuntime | undefined;

async function host(watch?: PipalRuntime['watch'], options?: Omit<Parameters<typeof createRuntime>[0], 'dataDir'>, shutdown?: AbortSignal) {
  dir ??= await mkdtemp(join(tmpdir(), 'pipal-sse-delta-'));
  runtime = await createRuntime({ dataDir: dir, ...options });
  if (watch) vi.spyOn(runtime, 'watch').mockImplementation(watch);
  const app = createApp({ runtime, dataDir: dir, origin, token, shutdown });
  const login = await app.request(origin + '/api/v1/session', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token })
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('Set-Cookie')!.split(';')[0];
  return {
    runtime,
    request: (path: string, method = 'GET', payload?: unknown, signal?: AbortSignal) => app.request(origin + '/api/v1' + path, {
      method, signal, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload)
    })
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await runtime?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
  runtime = undefined;
  dir = undefined;
});

function frame(wire: string) {
  const [event, data] = wire.split('\n');
  return { type: event.slice('event: '.length), data: data.slice('data: '.length) };
}

function frames(wire: string) {
  return wire.trimEnd().split('\n\n').map(frame);
}

function encode(type: string, body: object) {
  return 'event: ' + type + '\ndata: ' + JSON.stringify({ version: 1, ...body }) + '\n\n';
}

it('reconstructs every distinct JSON snapshot and preserves the exact legacy wire formats', async () => {
  const partial = 'α first line\r\nevent: fake\ndata: content 🙂'.repeat(3);
  const output = 'discard this. ' + partial;
  const tools = [{ name: 'bash', status: 'running', output }];
  const background = { taskId: '3', trigger: 'threshold' as const, blocking: false, attempt: 1 };
  const running: ConversationSnapshot = { ...first, status: 'running', partial, liveTools: tools, before: 17, yolo: true,
    compactions: [background] };
  const next: ConversationSnapshot = {
    ...running, partial: partial + '\ud83d',
    delegations: [{ conversationId: '2', assignmentId: '4', title: 'Review', status: 'stopping' }],
    compactions: [background, { taskId: '4', trigger: 'overflow', blocking: true, attempt: 1, retry: { from: 0, at: 42, reason: 'rate_limit' } }],
    liveTools: [{ ...tools[0], output: partial + ' tail', approval: { taskId: '4', park: 1, arguments: '{}' } }],
    liveSearches: [{ id: 'q', status: 'running', query: 'a' }]
  };
  const moved = {
    ...next, partial: partial + '🙂', liveTools: [{ ...tools[0], output: 'replacement' }],
    compactions: [background],
    messages: [first.messages[1], { id: '3.0', role: 'assistant' as const, text: 'New reply', failed: undefined }]
  };
  const failed: ConversationSnapshot = { ...first, messages: moved.messages, status: 'failed', error: 'model error', failureReason: 'context_limit',
    lastCompactionFailure: { taskId: '4', trigger: 'overflow', reason: 'unavailable' } };
  const steps = [first, running, { ...running, error: undefined, liveTools: [{ ...tools[0] }] }, next, moved, failed,
    { ...first, messages: moved.messages, error: undefined }];
  const { request } = await host(async function* () { yield* steps; });
  const path = '/conversations/1/events';
  const delta = await request(path + '?compact=1&delta=1');
  expect(delta.headers.get('Content-Type')).toContain('text/event-stream');
  expect(delta.headers.get('X-Accel-Buffering')).toBe('no');
  expect(delta.headers.has('Content-Encoding')).toBe(false);
  const result = frames(await delta.text());
  expect(result.map(value => value.type)).toEqual(['snapshot', ...Array(5).fill('delta')]);
  expect(JSON.parse(result[2].data).edits).toContainEqual(['slice', ['liveTools', 0, 'output'], 14, output.length, ' tail']);
  expect(JSON.parse(result[3].data).edits).toContainEqual(['slice', ['messages'], 1, 2, [{ id: '3.0', role: 'assistant', text: 'New reply' }]]);
  const replica = conversationReplica(first.id);
  const views = result.map(({ type, data }) => replica.receive(type, data));
  expect(views).toStrictEqual(JSON.parse(JSON.stringify(steps.filter((_, i) => i !== 2))));
  expect((views[0] as ConversationSnapshot).messages).toBe((views[1] as ConversationSnapshot).messages);
  expect(Object.isFrozen((views[1] as ConversationSnapshot).messages[0])).toBe(true);

  for (const query of ['', '?compact=1', '?delta=01']) {
    const expected = steps.map((snapshot, i) => query === '?compact=1' && snapshot.messages === steps[i - 1]?.messages
      ? encode('update', { snapshot: { ...snapshot, messages: undefined } }) : encode('snapshot', { snapshot })).join('');
    expect(await (await request(path + query)).text()).toBe(expected);
  }
});

it('keeps a rolling tool tail when many log lines have the same prefix', async () => {
  const lines = Array.from({ length: 36 }, (_, i) =>
    `PASS packages/web/src/extensions/shade/appearance/controls/components/preview-${i}.test.ts\n`);
  const output = lines.slice(0, 24).join('');
  const start = lines.slice(0, 12).join('').length;
  const tail = lines.slice(24).join('');
  const view = (output: string) => ({ ...first, liveTools: [{ name: 'bash', status: 'running', output }] });
  const { request } = await host(async function* () {
    yield view(output);
    yield view(output.slice(start) + tail);
  });
  const [, delta] = frames(await (await request('/conversations/1/events?delta=1')).text());
  expect(JSON.parse(delta.data).edits).toEqual([['slice', ['liveTools', 0, 'output'], start, output.length, tail]]);
});

it('restores generation backoff on reconnect after reopening SQLite and deletes it on wake and stop', async () => {
  // Hold Pi's clock still across reconnects. Its actual scheduler, storage and timers run normally.
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = Date.now();
  const secret = 'private-provider-response';
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const options = { mockResponse: async () => {
    if (++calls === 2) {
      await release.promise;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: secret });
    }
    return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429: ' + secret });
  } };
  let app = await host(undefined, options);
  const { id } = await app.runtime.create();
  const path = '/conversations/' + id;
  async function connect() {
    const response = await app.request(path + '/events?delta=1', 'GET', undefined, AbortSignal.timeout(5000));
    const reader = response.body!.getReader();
    const replica = conversationReplica(id);
    return { close: () => reader.cancel(), async until(matches: (s: ConversationSnapshot) => boolean) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Watch ended before the expected state');
        const wire = new TextDecoder().decode(value);
        expect(wire).not.toContain(secret);
        const { type, data } = frame(wire);
        const view = replica.receive(type, data);
        if (typeof view === 'string') throw new Error('Invalid frame: ' + view);
        if (matches(view)) return { type, view };
      }
    } };
  }
  let stream = await connect();
  try {
    expect((await stream.until(() => true)).type).toBe('snapshot');
    await app.runtime.submit(id, 'First request', 'one');
    const pending = await stream.until(s => !!s.retry);
    expect(pending.type).toBe('delta');
    expect(pending.view.retry).toEqual({ from: now, at: now + 250, attempt: 1, reason: 'rate_limit' });
    await stream.close();
    await app.runtime.close();
    app = await host(undefined, options);
    expect(await (await app.request(path)).json()).toEqual(pending.view);
    stream = await connect();
    expect(await stream.until(() => true)).toEqual({ type: 'snapshot', view: pending.view });

    vi.setSystemTime(now + 250);
    expect((await stream.until(s => !s.retry && s.status === 'running')).type).toBe('delta');
    release.resolve();
    expect((await stream.until(s => s.status === 'failed')).view).toMatchObject({ error: 'model error', failureReason: 'unknown' });
    await app.runtime.submit(id, 'Next request', 'two');
    const next = await stream.until(s => !!s.retry);
    expect(next.view.failureReason).toBeUndefined();
    await app.runtime.stop(id);
    const stopped = await stream.until(s => s.status === 'stopped');
    expect(stopped.view.retry).toBeUndefined();
    expect(stopped.view.failureReason).toBeUndefined();
    expect(stopped.view).toEqual(await (await app.request(path)).json());
    expect(calls).toBe(3);
  } finally {
    release.resolve();
    await stream.close();
  }
});

it('compares empty windows by value in delta mode and by identity in compact mode', async () => {
  const empty = { ...first, messages: [] };
  const streamed = { ...empty, partial: 'Streaming' };
  const copy = { ...streamed, messages: [] };
  const { request } = await host(async function* () { yield empty; yield streamed; yield copy; });
  const path = '/conversations/1/events?';
  const initial = encode('snapshot', { snapshot: empty });
  expect(await (await request(path + 'delta=1')).text()).toBe(initial +
    encode('delta', { revision: 1, edits: [['set', ['partial'], 'Streaming']] }));
  expect(await (await request(path + 'compact=1')).text()).toBe(initial +
    encode('update', { snapshot: { ...streamed, messages: undefined } }) + encode('snapshot', { snapshot: copy }));
});

it('ignores message key order and absent optional fields while comparing the full content', async () => {
  const initial: ConversationSnapshot = { ...first, messages: [
    { id: '1', role: 'assistant', text: 'Done', sources: [{ url: 'https://example.org', title: 'Source' }] }
  ] };
  const reordered: ConversationSnapshot = { ...initial, messages: [
    { sources: [{ title: 'Source', url: 'https://example.org' }], text: 'Done', role: 'assistant', id: '1', failed: undefined }
  ] };
  const changed = { ...reordered.messages[0], text: 'Correction' };
  const { request } = await host(async function* () {
    yield initial;
    yield reordered;
    yield { ...reordered, messages: [changed] };
  });
  const response = await request('/conversations/1/events?delta=1');
  expect(await response.text()).toBe(
    encode('snapshot', { snapshot: initial }) +
    encode('delta', { revision: 1, edits: [['set', ['messages'], [changed]]] })
  );
});

it('resyncs after a serialization error and starts the next watch with a full snapshot', async () => {
  const bad = { ...first, contextWindow: { ...first.contextWindow, used: 1n as unknown as number } };
  let attempt = 0;
  const { request } = await host(async function* () {
    if (++attempt === 1) {
      yield first;
      yield bad;
    } else yield { ...first, partial: 'New baseline' };
  });
  const path = '/conversations/1/events?delta=1';
  const replica = conversationReplica(first.id);
  const broken = frames(await (await request(path)).text());
  expect(broken).toHaveLength(2);
  expect(replica.receive(broken[0].type, broken[0].data)).toEqual(first);
  expect(replica.receive(broken[1].type, broken[1].data)).toBe('resync');
  expect(broken[1]).toEqual({ type: 'resync', data: '{"version":1}' });
  const [fresh] = frames(await (await request(path)).text());
  expect(fresh.type).toBe('snapshot');
  expect(replica.receive(fresh.type, fresh.data)).toEqual({ ...first, partial: 'New baseline' });
});

function watchTestConversation() {
  class Source extends EventTarget {
    static CLOSED = 2;
    static opened: Source[] = [];
    readyState = 1;
    onerror?: () => void;
    constructor(readonly url: string) { super(); Source.opened.push(this); }
    close() { this.readyState = Source.CLOSED; }
    send(type: string, body: object | string) {
      this.dispatchEvent(new MessageEvent(type, { data: typeof body === 'string' ? body : JSON.stringify(body) }));
    }
  }
  vi.useFakeTimers();
  vi.stubGlobal('EventSource', Source);
  const document = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  function setHidden(hidden: boolean) {
    document.hidden = hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  }
  const views: ConversationSnapshot[] = [];
  const reconnecting = vi.fn();
  const incompatible = vi.fn();
  const refresh = vi.fn();
  const stop = watchConversation(first.id, view => views.push(view), reconnecting, incompatible, refresh);
  return { Source, setHidden, views, reconnecting, incompatible, refresh, stop };
}

it('reconnects the browser after invalid edits or resync and keeps unsupported versions distinct', async () => {
  const { Source, views, reconnecting, incompatible, refresh, stop } = watchTestConversation();
  try {
    const original = Source.opened[0];
    expect(original.url).toMatch(/\/events\?delta=1$/);
    const previous: ConversationSnapshot = { ...first, status: 'running', retry: { from: 0, at: 123, attempt: 1, reason: 'rate_limit' },
      compactions: [{ taskId: '7', trigger: 'threshold', blocking: false, attempt: 1 }] };
    original.send('snapshot', { version: 1, snapshot: previous });
    original.send('delta', { version: 1, revision: 1, edits: [
      ['set', ['messages', 0, 'text'], 'Changed'],
      ['set', ['liveSearches'], 'not an array']
    ] });
    expect(original.readyState).toBe(Source.CLOSED);
    expect(views).toEqual([previous]);
    expect(reconnecting).not.toHaveBeenCalled();
    expect(incompatible).not.toHaveBeenCalled();
    const reconnected = Source.opened[1];
    original.send('snapshot', { version: 1, snapshot: previous });
    original.onerror?.();
    reconnected.send('snapshot', { version: 1, snapshot: { ...first, title: 'Reconnected', messages: [] } });
    reconnected.send('delta', { version: 1, revision: 1, edits: [['set', ['partial'], 'Continues']] });
    expect(views[1].retry).toBeUndefined();
    expect(views[1].compactions).toBeUndefined();
    expect(views.map(view => [view.title, view.partial, view.messages.length])).toEqual([
      ['Delta', '', 2], ['Reconnected', '', 0], ['Reconnected', 'Continues', 0]
    ]);

    await vi.advanceTimersByTimeAsync(conversationHeartbeatMs);
    expect(reconnecting).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
    reconnected.send('resync', { version: 1 });
    expect(reconnected.readyState).toBe(Source.CLOSED);
    const third = Source.opened[2];
    third.send('snapshot', { version: 1, snapshot: first });
    third.send('delta', { version: 1, revision: 1, edits: [['set', ['partial'], 'Resumed']] });
    expect(views.at(-1)?.partial).toBe('Resumed');
    third.send('snapshot', { version: 2, snapshot: first });
    expect(third.readyState).toBe(Source.CLOSED);
    expect(incompatible).toHaveBeenCalledOnce();
    stop.resync();
    await vi.advanceTimersByTimeAsync(3000);
    expect(Source.opened).toHaveLength(3);
  } finally { stop(); }
});

it.each([0, 2])('immediately replaces a failed EventSource (readyState %i) and backs off repeated failures', state => {
  const { Source, refresh, reconnecting, stop } = watchTestConversation();
  try {
    const initial = Source.opened[0];
    initial.readyState = state;
    initial.onerror?.();
    expect(initial.readyState).toBe(Source.CLOSED);
    const next = Source.opened[1];
    vi.advanceTimersByTime(500);
    expect(refresh).not.toHaveBeenCalled();
    next.send('snapshot', { version: 1, snapshot: first });
    expect(refresh).toHaveBeenCalledOnce();
    // A host that sends a baseline then immediately closes must not cause a tight retry loop.
    next.onerror?.();
    vi.advanceTimersByTime(749);
    expect(reconnecting).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reconnecting).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledTimes(2);
    stop.resync();
    vi.advanceTimersByTime(2249);
    expect(Source.opened).toHaveLength(2);
    vi.advanceTimersByTime(1);
    // A replacement stream cannot continue from the previous baseline.
    Source.opened[2].send('delta', { version: 1, revision: 1, edits: [['set', ['partial'], 'Needs a baseline']] });
    expect(Source.opened[2].readyState).toBe(Source.CLOSED);
    expect(refresh).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(3000);
    expect(Source.opened).toHaveLength(4);
    expect(reconnecting).toHaveBeenCalledOnce();
  } finally { stop(); }
});

it('replaces a stalled stream on demand once and cancels pending notices on hide or stop', () => {
  const { Source, setHidden, reconnecting, views, stop } = watchTestConversation();
  Source.opened[0].send('snapshot', { version: 1, snapshot: first });
  stop.resync();
  stop.resync();
  expect(Source.opened[0].readyState).toBe(Source.CLOSED);
  expect(Source.opened).toHaveLength(2);
  setHidden(true);
  stop.resync();
  vi.advanceTimersByTime(3000);
  expect(Source.opened[1].readyState).toBe(Source.CLOSED);
  expect(Source.opened).toHaveLength(2);
  setHidden(false);
  // A send accepted during tab resume should not wait for the 45-second timeout.
  stop.resync();
  expect(Source.opened[2].readyState).toBe(Source.CLOSED);
  Source.opened[3].send('snapshot', { version: 1, snapshot: first });
  stop.resync();
  stop();
  stop.resync();
  Source.opened[4].send('snapshot', { version: 1, snapshot: first });
  vi.advanceTimersByTime(3000);
  expect(Source.opened).toHaveLength(5);
  expect(views).toHaveLength(2);
  expect(reconnecting).not.toHaveBeenCalled();
});

it('requires a first snapshot and recovers a silent visible stream while leaving hidden tabs idle', async () => {
  const { Source, setHidden, reconnecting, views, refresh, stop } = watchTestConversation();
  const timeout = 3 * conversationHeartbeatMs;
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  try {
    const initial = Source.opened[0];
    await advance(timeout - 1);
    initial.send('ping', {}); // A connection without a baseline cannot apply deltas.
    await advance(1);
    expect(initial.readyState).toBe(Source.CLOSED);
    expect(Source.opened).toHaveLength(2);
    await advance(750);
    expect(reconnecting).toHaveBeenCalledOnce();
    expect(stop.refreshPending()).toBe(false); // The notice already triggered a refresh.
    const healthy = Source.opened[1];
    healthy.send('snapshot', { version: 1, snapshot: first });
    await advance(timeout - 1);
    healthy.send('ping', {});
    await advance(timeout - 1);
    expect(healthy.readyState).toBe(1);
    expect(views).toHaveLength(1);
    await advance(1);
    expect(healthy.readyState).toBe(Source.CLOSED);
    expect(Source.opened).toHaveLength(3);
    setHidden(true);
    await advance(timeout * 2);
    expect(Source.opened).toHaveLength(3);
    refresh.mockClear();
    // A focus event on either side of visibilitychange can rely on this refresh.
    expect(stop.refreshPending()).toBe(true);
    setHidden(false);
    expect(stop.refreshPending()).toBe(true);
    expect(Source.opened).toHaveLength(4);
    Source.opened[3].send('snapshot', { version: 1, snapshot: first });
    expect(stop.refreshPending()).toBe(false);
    await advance(1000);
    expect(reconnecting).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
  } finally { stop(); }
  await advance(timeout * 2);
  expect(Source.opened).toHaveLength(4);
});

it.each(['{', '{"version":1,"snapshot":null}'])('treats a malformed snapshot payload as incompatible (%s)', data => {
  expect(conversationReplica(first.id).receive('snapshot', data)).toBe('incompatible');
});

it.each([
  ['status', 'future-status'],
  ['messages', [null]],
  ['liveTools', [null]],
  ['retry', { attempt: 0, from: 0, at: 1000, reason: 'rate_limit' }],
  ['retry', { attempt: 1, at: 1000, reason: 'rate_limit' }],
  ['retry', { attempt: 1, from: 0, at: 1000, reason: 'raw provider response' }],
  ['compactions', [{ taskId: '4', trigger: 'threshold', blocking: 'false', attempt: 1 }]],
  ['compactions', [{ taskId: '4', trigger: 'overflow', blocking: true, attempt: 1, retry: { at: 'soon', reason: 'unavailable' } }]],
  ['lastCompactionFailure', { taskId: '4', trigger: 'threshold', reason: 'raw provider response' }],
  ['failureReason', 'raw provider response'],
  ['delegations', 'not an array'],
  ['delegations', [{ conversationId: '2', assignmentId: '4', title: 'Review', status: 'unknown' }]],
  ['delegations', [{ conversationId: 2, assignmentId: '4', title: 'Review', status: 'running' }]],
  ['delegations', [{ conversationId: '2', title: 'Review', status: 'running' }]],
  ['delegations', [{ conversationId: '2', assignmentId: 4, title: 'Review', status: 'running' }]],
  ['liveSearches', 'not an array'],
  ['liveSearches', [{ id: 'search', status: 'running', queries: [42] }]],
  ['messages', [{ ...first.messages[0], timestamp: 'now' }]],
  ['messages', [{ ...first.messages[0], attachments: [{ name: 'file.txt', text: null }] }]],
  ['messages', [{ ...first.messages[0], attachments: [{ id: 'a', name: 'file.txt', mimeType: 'text/plain', mode: true }] }]],
  ['messages', [{ ...first.messages[1], calls: [{ id: 'call', name: 'tool', arguments: {} }] }]],
  ['messages', [{ ...first.messages[1], sources: [{ url: true }] }]],
  ['messages', [{ ...first.messages[1], searches: [{ id: 'search', status: 'unknown' }] }]],
  ['messages', [{ ...first.messages[1], artifact: { id: 'a', title: 'Page' } }]],
  ['liveTools', [{ name: 'tool', status: 'running', output: '', approval: { taskId: 'task', park: 1, arguments: {} } }]],
  ['delegations', [{
    conversationId: '2', assignmentId: '4', title: 'Review', status: 'waiting', approvals: [{ name: 'tool', approval: { taskId: 'task', park: '1', arguments: '{}' } }]
  }]]
] as const)('rejects malformed %s on full and delta frames (%j)', (field, value) => {
  const replica = conversationReplica(first.id);
  const initial: ConversationSnapshot = field === 'failureReason' ? { ...first, status: 'failed', error: 'model error' } : { ...first, status: 'running' };
  const baseline = replica.receive('snapshot', JSON.stringify({ version: 1, snapshot: initial })) as ConversationSnapshot;
  expect(replica.receive('snapshot', JSON.stringify({ version: 1, snapshot: { ...initial, [field]: value } }))).toBe('incompatible');
  expect(() => replica.receive('delta', JSON.stringify({
    version: 1, revision: 1, edits: [['set', ['messages', 0, 'text'], 'Changed'], ['set', [field], value]]
  }))).toThrow();
  const next = replica.receive('delta', '{"version":1,"revision":1,"edits":[["set",["partial"],"valid"]]}') as ConversationSnapshot;
  expect(next).toEqual({ ...initial, partial: 'valid' });
  expect(next.messages).toBe(baseline.messages);
});

it('accepts additive snapshot, message and search fields', () => {
  const snapshot = { ...first, extra: { enabled: true }, messages: [{ ...first.messages[0], extra: [1] }],
    liveSearches: [{ id: 'search', status: 'running', queries: ['one'], extra: true }] };
  const replica = conversationReplica(first.id);
  expect(replica.receive('snapshot', JSON.stringify({ version: 1, snapshot }))).toEqual(snapshot);
  const next = replica.receive('delta', JSON.stringify({
    version: 1, revision: 1, edits: [['set', ['liveSearches', 0, 'extra'], false]]
  }));
  expect(next).toEqual({ ...snapshot, liveSearches: [{ ...snapshot.liveSearches[0], extra: false }] });
});

it.each([
  '{',
  { revision: 2, edits: [['set', ['partial'], 'Skipped a frame']] },
  { revision: 1, edits: [] },
  { revision: 1, edits: [['delete', ['messages']]] },
  { revision: 1, edits: [['slice', ['partial'], 0, 1, 'out of bounds']] },
  { revision: 1, edits: [['set', ['messages', 'length'], 0]] },
  { revision: 1, edits: [['set', ['__proto__', 'polluted'], true]] }
])('rejects malformed delta frame %j', data => {
  const replica = conversationReplica(first.id);
  replica.receive('snapshot', JSON.stringify({ version: 1, snapshot: first }));
  expect(() => replica.receive('delta', typeof data === 'string' ? data : JSON.stringify({ version: 1, ...data }))).toThrow();
  expect(replica.receive('delta', '{"version":1,"revision":1,"edits":[["set",["partial"],"valid"]]}')).toEqual({ ...first, partial: 'valid' });
});

it('exposes projected artifacts and approvals without publishing the artifact source or private scope', async () => {
  const html = '<p>private artifact source</p>';
  const scope = 'private-workspace-scope';
  const extension = defineExtension({ name: 'test.delta-workspace', tools: [defineTool({
    name: 'review', description: 'Review changes.', parameters: obj({}), replay: 'unsafe', async execute() { return {}; }
  })] });
  const { request, runtime } = await host(undefined, {
    extensions: [webArtifactsExtension, extension],
    agent: { model: 'faux/faux-1', instructions: '' },
    workspaceApproval: { scope, extensions: [extension.name] },
    mockResponse: ctx => {
      const tools = ctx.messages.filter(message => message.role === 'toolResult');
      const published = tools[0]?.content[0];
      const call = tools.length === 0 ? fauxToolCall('publish_web_artifact', { title: 'Preview', html })
        : tools.length === 1 && published?.type === 'text'
          ? fauxToolCall('read_web_artifact', { id: /^Published web artifact (\d+):/.exec(published.text)?.[1] ?? '' })
          : tools.length === 2 ? fauxToolCall('review', {}) : undefined;
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  });
  const { id } = await runtime.create();
  const path = '/conversations/' + id;
  const response = await request(path + '/events?delta=1', 'GET', undefined, AbortSignal.timeout(4000));
  const reader = response.body!.getReader();
  const replica = conversationReplica(id);
  try {
    await runtime.submit(id, 'Publish, read and review the preview.', 'delta-artifacts');
    let approved = false;
    let view: ConversationSnapshot;
    do {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      const wire = new TextDecoder().decode(chunk.value);
      expect(wire).not.toContain(html);
      expect(wire).not.toContain(scope);
      const { type, data } = frame(wire);
      const snapshot = replica.receive(type, data);
      if (typeof snapshot === 'string') throw new Error('Expected a snapshot');
      view = snapshot;
      const approval = view.liveTools.find(tool => tool.approval)?.approval;
      if (approval && !approved) {
        expect(approval).toMatchObject({ arguments: '{}', park: expect.any(Number) });
        expect((await request(path + '/workspace-approvals/' + approval.taskId, 'POST', { allow: true, park: approval.park })).status).toBe(200);
        approved = true;
      }
    } while (view.status === 'running' || !view.messages.some(message => message.role === 'user'));
    expect(approved).toBe(true);
    expect(view.liveTools).toEqual([]);
    expect(view.messages).toContainEqual(expect.objectContaining({
      artifact: expect.objectContaining({ title: 'Preview', conversationId: id })
    }));
    expect(view.messages).toContainEqual(expect.objectContaining({ name: 'read_web_artifact', text: 'Read saved artifact source.' }));
    expect(view).toStrictEqual(await (await request(path)).json());
  } finally { await reader.cancel(); }
});

it('limits buffered deltas and releases blocked writes on shutdown', async () => {
  const shutdown = new AbortController();
  let pulled = 0;
  const closed = Promise.withResolvers<void>();
  const { request } = await host(async function* () {
    try {
      while (true) yield { ...first, partial: String(++pulled) };
    } finally { closed.resolve(); }
  }, undefined, shutdown.signal);
  const response = await request('/conversations/1/events?delta=1');
  expect(pulled).toBeLessThanOrEqual(2);
  const reader = response.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  shutdown.abort();
  // Shutdown releases blocked writes without needing the client to drain its buffer.
  await closed.promise;
  // Middleware scheduling may leave one frame queued before the abort.
  if (!(await reader.read()).done) expect((await reader.read()).done).toBe(true);
  expect(pulled).toBeLessThanOrEqual(3);
});

it('returns a JSON 404 for a missing delta watch before opening a stream', async () => {
  const { request } = await host();
  const response = await request('/conversations/missing/events?delta=1');
  expect(response.status).toBe(404);
  expect(response.headers.get('Content-Type')).toContain('application/json');
  expect(await response.json()).toMatchObject({ error: 'Conversation not found.' });
});

it.each(['logout', 'expiry'])('sends a heartbeat and aborts the delta watch on %s', async ending => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const ended = Promise.withResolvers<void>();
  const { request } = await host(async function* (_, signal) {
    try {
      yield first;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    } finally { ended.resolve(); }
  });
  const response = await request('/conversations/1/events?delta=1');
  const reader = response.body!.getReader();
  try {
    expect((await reader.read()).done).toBe(false);
    const heartbeat = reader.read();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(new TextDecoder().decode((await heartbeat).value)).toBe('event: ping\ndata: {}\n\n');
    if (ending === 'logout') {
      expect((await request('/session', 'DELETE')).status).toBe(200);
    } else vi.advanceTimersByTime(sessionSeconds * 1000 - 15_000);
    await ended.promise;
    const tail = await reader.read();
    if (!tail.done) {
      expect(new TextDecoder().decode(tail.value)).toBe('event: ping\ndata: {}\n\n');
      expect((await reader.read()).done).toBe(true);
    }
  } finally { await reader.cancel(); }
});
