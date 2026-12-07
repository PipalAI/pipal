import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  AgentDoc, Harness, ToolTask, configure, createRegistry, defineDoc, defineExtension, defineTool, hook,
  type AgentChange, type Conversation, type ConversationId
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { UserMessage } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, str } from '@earendil-works/pi-schema';
import type { ConversationSnapshot, WorkspaceApprovalRequest } from '../src/contracts.ts';
import { createRuntime, type PipalRuntime, type RuntimeOptions, type WorkspaceLocations } from '../src/index.ts';
import { modelRegistry } from '../src/models.ts';
import * as routineSchedule from '../src/routine-schedule.ts';
import { manualClock } from '../../../tests/manual-clock.ts';
import { webArtifactsExtension } from '../src/web-artifacts.ts';

const roots: string[] = [];
const runtimes: PipalRuntime[] = [];
async function open(options: Partial<RuntimeOptions> = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'pipal-core-'));
  if (!roots.includes(dataDir)) roots.push(dataDir);
  const runtime = await createRuntime({ dataDir, ...options });
  runtimes.push(runtime);
  return runtime;
}
// Follows a chat's snapshots across steps, as a client's open stream does. Each wait ends within 5 s of opening
// the stream, and a miss says what was missing.
function follow(runtime: PipalRuntime, id: string) {
  const states = runtime.watch(id, AbortSignal.timeout(5_000));
  let last: ConversationSnapshot | undefined;
  return {
    async until<T>(what: string, pick: (state: ConversationSnapshot) => T | undefined) {
      for (let step = await states.next(); !step.done; step = await states.next()) {
        const found = pick(last = step.value);
        if (found !== undefined) return found;
      }
      throw new Error(`Chat ${id} showed no ${what} within 5 s. Last status: ${last?.status}, tools: ${JSON.stringify(last?.liveTools)}`);
    },
    close: () => states.return(undefined)
  };
}
async function until<T>(runtime: PipalRuntime, id: string, what: string, pick: (state: ConversationSnapshot) => T | undefined) {
  const stream = follow(runtime, id);
  try { return await stream.until(what, pick); } finally { await stream.close(); }
}
const settled = (runtime: PipalRuntime, id: string) =>
  until(runtime, id, 'finished run', state => state.status === 'running' ? undefined : state);

const approval = (runtime: PipalRuntime, id: string, accept = (_request: WorkspaceApprovalRequest) => true) =>
  until(runtime, id, 'workspace approval', state => state.liveTools.find(tool => tool.approval && accept(tool.approval))?.approval);
// Decides the request that a chat's snapshot shows, naming its park as the card does.
async function decide(runtime: PipalRuntime, id: string, allow: boolean) {
  const request = await approval(runtime, id);
  await runtime.approveWorkspace(id, request.taskId, allow, request.park);
}
const delegated = (runtime: PipalRuntime, id: string) =>
  until(runtime, id, 'delegation', state => state.liveTools.find(tool => tool.delegation)?.delegation?.conversationId);
const running = (runtime: PipalRuntime, id: string) =>
  until(runtime, id, 'running command', state => state.liveTools.find(tool => tool.name === 'bash' && tool.status === 'running'));
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const path of roots.splice(0)) await rm(path, { force: true, recursive: true });
});
// Test tools gated like the isolated project tools. The command "slow" runs until its run ends.
function workspaceTool() {
  const calls: string[] = [];
  const details: unknown[] = [];
  const extension = defineExtension({
    name: 'test.workspace',
    tools: [defineTool({
      name: 'bash', description: 'Run a command in the test workspace.', parameters: obj({ command: str() }), replay: 'unsafe',
      async execute({ command }, _api, ctx) {
        calls.push(command);
        if (command === 'slow') await new Promise(resolve => ctx.abortSignal?.addEventListener('abort', resolve, { once: true }));
        return { usage: { input: 5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
          cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } } };
      }
    }), defineTool({
      name: 'read', description: 'Read a test workspace file.', parameters: obj({ path: str() }), replay: 'safe',
      async execute({ path }) {
        calls.push(`read ${path}`);
        return { output: [{ type: 'text', text: 'contents' }] };
      }
    })],
    hooks: [hook(ToolTask, { afterTool: (call, result) => { if (call.name === 'bash') details.push(result.details); return undefined; } })]
  });
  const developer = { id: 'developer', name: 'Developer', model: 'faux/faux-1', instructions: '', extensions: [extension.name] };
  return { extension, developer, calls, details, workspaceApproval: { scope: 'a', extensions: [extension.name] } };
}
// A chat that can delegate hands the user's text to Developer, which runs it as a test command.
const runScript: NonNullable<RuntimeOptions['mockResponse']> = ctx => {
  const tools = getCurrentTools(ctx.messages).map(tool => tool.name);
  const text = contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '');
  if (ctx.messages.at(-1)?.role === 'toolResult' || !tools.length) return fauxAssistantMessage('Done.');
  return fauxAssistantMessage(tools.includes('delegate') ? fauxToolCall('delegate', { profile: 'developer', task: text })
    : text.startsWith('read ') ? fauxToolCall('read', { path: text.slice(5) }) : fauxToolCall('bash', { command: text }), { stopReason: 'toolUse' });
};
// Stores a chat's agent change as an earlier build did, outside Pipal.
async function storeAgentChange(dataDir: string, id: string, change: AgentChange) {
  const providers = modelRegistry({ dataDir });
  const harness = await Harness.open(await openNodeSqliteStorage(join(dataDir, 'durable.sqlite')), {
    models: providers.models, registry: createRegistry()
  }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(tx => configure(tx, Number(id) as ConversationId, change), BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await providers.close();
  }
}

it('reuses a conversation creation receipt concurrently and after reopening the store', async () => {
  let runtime = await open();
  const key = crypto.randomUUID();
  const create = () => runtime.create({ title: 'First send' }, key);
  const [first, retry] = await Promise.all([create(), create()]);
  expect(retry.id).toBe(first.id);
  await runtime.close();
  runtime = await open({ dataDir: roots[0] });
  expect((await create()).id).toBe(first.id);
  await expect(runtime.create({ title: 'Different' }, key)).rejects.toMatchObject({ status: 409 });
  expect(await runtime.list()).toHaveLength(1);
});

it('rejects NUL and lone surrogates in request IDs and keeps valid Unicode receipts usable', async () => {
  const runtime = await open();
  const input = { title: 'Unicode receipts' };
  const { id } = await runtime.create(input, 'receipt-🪁');
  const invalid = { status: 400, message: 'Request IDs must be well-formed Unicode without NUL characters.' };
  for (const requestId of ['receipt-\0', 'receipt-\uD83E', 'receipt-\uDE81']) {
    await expect(runtime.create(input, requestId)).rejects.toMatchObject(invalid);
    await expect(runtime.submit(id, 'Invalid input', requestId)).rejects.toMatchObject(invalid);
  }

  expect((await runtime.create(input, 'receipt-🪁')).id).toBe(id);
  const receipt = await runtime.submit(id, 'Valid input', 'message-🪁');
  const state = await settled(runtime, id);
  expect(await runtime.submit(id, 'Valid input', 'message-🪁')).toEqual(receipt);
  expect(await runtime.list()).toHaveLength(1);
  expect(state.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['Valid input']);
});

it.each(['blocking', 'background', 'overflow'])('shows %s compaction, its backoff and its last failure independently of the run', async mode => {
  const blocking = mode !== 'background';
  const trigger = mode === 'overflow' ? 'overflow' : 'threshold';
  let runtime = await open();
  const { id } = await runtime.create();
  await runtime.submit(id, 'Seed the history.', 'seed');
  await settled(runtime, id);
  await runtime.close();
  // The faux model has a 128000-token window. Make Pi compact a short fixture on the next request.
  await storeAgentChange(roots[0], id, { compaction: {
    keepRecentTokens: 1, reserveTokens: mode === 'blocking' ? 128000 : 16384, backgroundTokens: mode === 'background' ? 128000 : 0
  } });
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  let overflow = trigger === 'overflow';
  const secret = 'private-provider-diagnostic';
  runtime = await open({ dataDir: roots[0], mockResponse: async ctx => {
    if (!getCurrentSystemPrompt(ctx.messages).includes('context summarization assistant')) {
      if (!overflow) return fauxAssistantMessage('Done.');
      overflow = false;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Prompt is too long: ' + secret });
    }
    if (++attempts === 1) return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429: ' + secret });
    if (attempts === 2) {
      await release.promise;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401: ' + secret });
    }
    return fauxAssistantMessage('Saved summary.');
  } });
  try {
    await runtime.submit(id, 'Continue.', 'compact');
    const schedule = await until(runtime, id, 'summary retry', s => s.compactions?.find(task => task.retry));
    expect(schedule).toMatchObject({ trigger, blocking, attempt: 1, retry: { at: expect.any(Number), reason: 'rate_limit' } });
    const active = await until(runtime, id, 'next summary attempt', s =>
      s.compactions?.[0].attempt === 2 && s.status === (blocking ? 'running' : 'idle') ? s : undefined);
    expect(active.compactions).toEqual([{ taskId: schedule.taskId, trigger, blocking, attempt: 2 }]);
    expect(active.retry).toBeUndefined();
    expect(active.lastCompactionFailure).toBeUndefined();
    expect((await runtime.get(id)).compactions).toEqual(active.compactions);
    release.resolve();
    const ended = await until(runtime, id, 'failed compaction', s => s.lastCompactionFailure && s.status !== 'running' ? s : undefined);
    expect(ended.compactions).toBeUndefined();
    expect(ended.lastCompactionFailure).toEqual({ taskId: schedule.taskId, trigger, reason: 'authentication' });
    expect(ended.status).toBe(blocking ? 'failed' : 'idle');
    expect(ended.error).toBe(blocking ? 'model error' : undefined);
    expect(ended.failureReason).toBe(trigger === 'overflow' ? 'context_limit' : blocking ? 'compaction' : undefined);
    expect(JSON.stringify([schedule, active, ended])).not.toContain(secret);

    overflow = trigger === 'overflow';
    await runtime.submit(id, 'Try again.', 'recover');
    const recovered = await until(runtime, id, 'saved summary', s =>
      s.status === 'idle' && s.messages.some(msg => msg.role === 'system' && msg.text.includes('Saved summary.')) ? s : undefined);
    expect(recovered.compactions).toBeUndefined();
    expect(recovered.lastCompactionFailure).toBeUndefined();
    expect(recovered.failureReason).toBeUndefined();
  } finally { release.resolve(); }
});

it('ends an overflow after streamed text without compacting or replaying the request', async () => {
  let runtime = await open();
  const { id } = await runtime.create();
  await runtime.submit(id, 'Seed the history.', 'seed');
  await settled(runtime, id);
  await runtime.close();
  // Make the seeded history eligible for overflow compaction, as in the early overflow case above.
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } });

  const mockResponse = vi.fn<NonNullable<RuntimeOptions['mockResponse']>>()
    .mockReturnValueOnce(fauxAssistantMessage('First words', { stopReason: 'error', errorMessage: 'Prompt is too long' }))
    .mockReturnValue(fauxAssistantMessage('Unexpected follow-up.'));
  runtime = await open({ dataDir: roots[0], mockResponse });
  await runtime.submit(id, 'Continue.', 'overflow-after-text');
  const state = await settled(runtime, id);
  expect(mockResponse).toHaveBeenCalledOnce();
  expect(state).toMatchObject({ status: 'failed', failureReason: 'context_limit' });
  expect(state.messages.at(-1)).toMatchObject({ text: 'First words', failed: true });
});

it('disconnects and reattaches during generation, retaining the final answer and usage', async () => {
  const runtime = await open();
  const { id } = await runtime.create();
  const ctrl = new AbortController();
  const stream = runtime.watch(id, ctrl.signal);
  const first = (await stream.next()).value;
  expect(first?.status).toBe('idle');
  await runtime.configure(id, { title: 'Renamed' });
  expect((await stream.next()).value?.messages).toBe(first?.messages);
  const text = 'stream the answer '.repeat(16);
  await runtime.submit(id, text, 'first');
  const running = (await stream.next()).value;
  expect(running?.status).toBe('running');
  expect(running?.messages).toContainEqual(expect.objectContaining({ role: 'user', text }));
  ctrl.abort();
  expect((await stream.next()).done).toBe(true);
  const state = await settled(runtime, id);
  expect(state.messages.map(m => m.text)).toEqual([text, `Local echo: ${text}`]);
  expect((await runtime.sessionInfo(id)).tokens.total).toBeGreaterThan(0);
});

it('keeps the run ID as sequential tools start and changes it between rounds', async () => {
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  const extension = defineExtension({
    name: 'test.tool-identity',
    tools: [defineTool({
      name: 'hold', description: 'Wait until the test releases this call.', parameters: obj({ step: str() }),
      executionMode: 'sequential',
      async execute({ step }) {
        await gates[Number(step)].promise;
        return {};
      }
    })]
  });
  const call = (step: number, id: string) => fauxToolCall('hold', { step: String(step) }, { id });
  const runtime = await open({
    extensions: [extension],
    profiles: [{ id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: [extension.name] }],
    mockResponse: ctx => {
      const results = ctx.messages.filter(message => message.role === 'toolResult').length;
      if (results === 0) return fauxAssistantMessage([call(0, 'reused'), call(1, 'second')], { stopReason: 'toolUse' });
      if (results === 2) return fauxAssistantMessage(call(2, 'reused'), { stopReason: 'toolUse' });
      return fauxAssistantMessage('Done.');
    }
  });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Run the calls.', 'tool-rounds');
  const stream = follow(runtime, id);
  try {
    const first = await stream.until('first running call with a pending slot', state =>
      state.liveTools[0]?.status === 'running' && state.liveTools[1]?.status === 'pending' ? state : undefined);
    expect(first.runId).toEqual(expect.any(String));

    gates[0].resolve();
    const started = await stream.until('second running call', state =>
      state.liveTools[1]?.status === 'running' ? state : undefined);
    expect(started.runId).toBe(first.runId);

    gates[1].resolve();
    const replacement = await stream.until('next tool round', state =>
      state.liveTools.length === 1 && state.liveTools[0].status === 'running' ? state : undefined);
    expect(replacement.messages.flatMap(message => message.calls?.map(call => call.id) ?? []))
      .toEqual(['reused', 'second', 'reused']);
    expect(replacement.runId).toEqual(expect.any(String));
    expect(replacement.runId).not.toBe(first.runId);

    gates[2].resolve();
    expect(await stream.until('finished run', state => state.status === 'running' ? undefined : state.status)).toBe('idle');
  } finally {
    for (const gate of gates) gate.resolve();
    await stream.close();
  }
}, 15_000);

it('sends attachment content to the model and retains only display metadata in history and snapshots', async () => {
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'cGl4ZWxz' };
  const page = { type: 'text' as const, text: 'Page 1: original PDF text' };
  const picture = { id: 'pic', name: 'sample.png', mimeType: 'image/png' };
  const pdf = { id: 'doc', name: 'report.pdf', mimeType: 'application/pdf', mode: 'text' };
  const prepare = vi.fn(async () => [{ ...picture, parts: [image] }, { ...pdf, parts: [page] }]);
  let received: unknown;
  const runtime = await open({ mockResponse(context) {
    received = context.messages.findLast(message => message.role === 'user')?.content;
    return fauxAssistantMessage('Received both attachments.');
  } });
  const { id } = await runtime.create();
  const batch = { ids: ['pic', 'doc'], prepare };
  const receipt = await runtime.submit(id, '', 'attachments', batch);
  const state = await settled(runtime, id);
  expect(prepare).toHaveBeenCalledExactlyOnceWith(true);
  expect(received).toEqual([image, page]);
  expect(state.messages[0]).toMatchObject({ text: '', attachments: [picture, pdf] });
  expect(JSON.stringify(state)).not.toContain(image.data);
  expect(JSON.stringify(state)).not.toContain(page.text);

  await runtime.close();
  const reopened = await open({ dataDir: roots[0] });
  expect((await reopened.history(id, Number.MAX_SAFE_INTEGER)).messages).toEqual(state.messages);
  expect(await reopened.submit(id, '', 'attachments', batch)).toEqual(receipt);
  await expect(reopened.submit(id, '', 'attachments', { ...batch, ids: ['doc', 'pic'] })).rejects.toMatchObject({ status: 409 });
  await expect(reopened.submit(id, 'new text', 'attachments', batch)).rejects.toMatchObject({ status: 409 });
  expect(prepare).toHaveBeenCalledTimes(1);
});

it('lets saved chats publish and revise artifacts without putting the source in snapshots', async () => {
  const old = await open();
  const { id } = await old.create();
  const other = (await old.create()).id;
  await old.close();

  const html = '<!doctype html><button>First</button>';
  const revised = html.replace('First', 'Second');
  let originalId = '';
  const runtime = await open({ dataDir: roots[0], extensions: [webArtifactsExtension], profiles: [{
    id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: 'Publish a demo in chat.', extensions: [webArtifactsExtension.name]
  }], mockResponse(ctx) {
    const input = ctx.messages.findLastIndex(message => message.role === 'user');
    const action = contentText(ctx.messages[input].content);
    const result = ctx.messages.slice(input + 1).findLast(message => message.role === 'toolResult');
    expect(getCurrentTools(ctx.messages).map(tool => tool.name)).toContain('publish_web_artifact');
    if (action === 'make' && !result) {
      return fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Demo', html }), { stopReason: 'toolUse' });
    }
    if (action === 'revise' && !result) {
      return fauxAssistantMessage(fauxToolCall('read_web_artifact', { id: originalId }), { stopReason: 'toolUse' });
    }
    if (action === 'revise' && result?.toolName === 'read_web_artifact') {
      expect(contentText(result.content)).toBe(html);
      return fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Demo', html: revised, revises: originalId }), { stopReason: 'toolUse' });
    }
    if (action === 'cross-chat' && !result) {
      return fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Other', html, revises: originalId }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('Done.');
  } });
  await runtime.submit(id, 'make', 'first');
  const first = await settled(runtime, id);
  const original = first.messages.find(msg => msg.artifact)?.artifact;
  expect(original).toMatchObject({ conversationId: id, title: 'Demo' });
  originalId = original!.id;
  expect(JSON.stringify(first)).not.toContain(html);
  await runtime.submit(id, 'revise', 'second');
  const second = await settled(runtime, id);
  const revision = second.messages.find(msg => msg.artifact?.revises === originalId)?.artifact;
  expect(revision).toMatchObject({ conversationId: id, title: 'Demo', revises: originalId });
  expect(JSON.stringify(second)).not.toContain('doctype');
  await runtime.submit(other, 'cross-chat', 'other');
  const denied = await settled(runtime, other);
  expect(denied.messages.some(msg => msg.artifact)).toBe(false);
  expect(denied.messages.find(msg => msg.name === 'publish_web_artifact')).toMatchObject({ failed: true });
  await expect(runtime.webArtifact(other, originalId)).rejects.toMatchObject({ status: 404 });
  await runtime.close();

  const reopened = await open({ dataDir: roots[0] });
  expect(await reopened.webArtifact(id, originalId)).toEqual({ title: 'Demo', html });
  expect(await reopened.webArtifact(id, revision!.id)).toEqual({ title: 'Demo', html: revised, revises: originalId });
  expect((await reopened.history(id, Number.MAX_SAFE_INTEGER)).messages).toEqual(second.messages);
});

it('checks the active model during attachment admission when it changes during preparation', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'local-test');
  try {
    const runtime = await open({ deepseekModel: 'deepseek-v4-pro' });
    const textModel = 'deepseek/deepseek-v4-pro';
    expect(runtime.models.find(model => model.id === textModel)?.supportsImages).toBe(false);
    const { id } = await runtime.create({ model: textModel });
    const image = { type: 'image' as const, data: 'cGl4', mimeType: 'image/png' };
    const file = { id: 'pic', name: 'pic.png', mimeType: image.mimeType, parts: [image] };
    await expect(runtime.submit(id, '', 'picture', { ids: [file.id], prepare: async () => [file] })).rejects.toMatchObject({ status: 400 });
    const preparedFor: boolean[] = [];
    await runtime.submit(id, '', 'picture', { ids: ['pic'], async prepare(supportsImages) {
      preparedFor.push(supportsImages);
      if (!supportsImages) await runtime.configure(id, { model: 'faux/faux-1' });
      return [file];
    } });
    expect(preparedFor).toEqual([false, true]);
    await settled(runtime, id);
  } finally { vi.unstubAllEnvs(); }
});

it('keeps metadata and the selected model across restart, validates changes and rejects archived submissions', async () => {
  const first = await open();
  const { id } = await first.create({ title: 'Scratch' });
  await expect(first.configure(id, { title: 'Wrong', model: 'faux/missing' })).rejects.toMatchObject({ status: 400 });
  expect((await first.get(id)).title).toBe('Scratch');
  await first.configure(id, { title: 'Questions', archived: true });
  await first.close();
  const second = await open({ dataDir: roots[0] });
  expect(await second.list()).toMatchObject([{ id, title: 'Questions', archived: true, model: 'faux/faux-1' }]);
  await expect(second.submit(id, 'Hello', 'second')).rejects.toMatchObject({ status: 409 });
  await second.configure(id, { archived: false });
  await second.submit(id, 'Hello', 'second');
  expect((await settled(second, id)).status).toBe('idle');
});

it('continues a saved chat after its profile is retired', async () => {
  const profile = 'editor';
  const first = await open({ profiles: [{ id: profile, name: profile, model: 'faux/faux-1', instructions: 'Legacy instructions.', extensions: [] }] });
  const { id } = await first.create({ profile });
  await first.submit(id, 'Earlier message', 'earlier');
  const { messages } = await settled(first, id);
  await first.close();
  const reopened = await open({ dataDir: roots[0] });

  await expect(reopened.create({ profile })).rejects.toMatchObject({ status: 400 });
  expect(await reopened.list()).toMatchObject([{ id, profile }]);
  expect((await reopened.get(id)).messages).toEqual(messages);
  await reopened.submit(id, 'Continue', 'continue');
  expect((await settled(reopened, id)).messages.at(-1)?.text).toBe('Local echo: Continue');
  expect((await reopened.configure(id, { profile: 'chat' })).profile).toBe('chat');
});

it('migrates retired bundled chats to the unified agent and keeps history, model and custom profiles', async () => {
  const ids = ['developer', 'sysadmin', 'reviewer', 'editor', 'planner'];
  const makeProfile = (id: string) => ({ id, name: id, model: 'faux/faux-1', instructions: `Old ${id}.`, extensions: [] });
  let runtime = await open({ profiles: [...ids.map(makeProfile), makeProfile('custom')] });
  const chats = await Promise.all([...ids, 'custom'].map(profile => runtime.create({ profile, title: profile })));
  await runtime.submit(chats[0].id, 'Remember this.', 'original');
  const original = await settled(runtime, chats[0].id);
  await runtime.close();

  const received: string[][] = [];
  const notes = defineExtension({ name: 'mcp.notes', tools: [defineTool({
    name: 'create_note', description: 'Create a note.', parameters: obj({}),
    execute: async () => ({ output: [{ type: 'text', text: 'Created.' }] })
  })] });
  runtime = await open({ dataDir: roots[0], delegationEnabled: false, extensions: [notes], profiles: [
    { id: 'chat', name: 'Pipal', instructions: 'Do the task directly.', extensions: ['unavailable'], allEnabledExtensions: true },
    makeProfile('reviewer'), makeProfile('custom')
  ], mockResponse: ctx => {
    received.push(getCurrentTools(ctx.messages).map(tool => tool.name));
    return fauxAssistantMessage(getCurrentSystemPrompt(ctx.messages));
  } });
  expect(runtime.profiles.map(profile => profile.id)).toEqual(['chat', 'reviewer', 'custom']);
  for (const chat of chats) {
    expect(await runtime.get(chat.id)).toMatchObject({
      profile: ['custom', 'reviewer'].includes(chat.profile) ? chat.profile : 'chat', model: chat.model, title: chat.title
    });
  }
  expect((await runtime.get(chats[0].id)).messages).toEqual(original.messages);
  await runtime.submit(chats[0].id, 'Continue.', 'continue');
  expect((await settled(runtime, chats[0].id)).messages.at(-1)?.text).toContain('Do the task directly.');
  expect(received).toEqual([['create_note']]);
  await expect(runtime.create({ profile: 'developer' })).rejects.toMatchObject({ status: 400 });
});

it.each([true, false])('chooses the loaded workspace reader over the host reader: %s', async coding => {
  const reader = (name: string, result: string) => defineExtension({ name, tools: [defineTool({
    name: 'read', description: 'Read a project file.', parameters: obj({}),
    execute: async () => ({ output: [{ type: 'text', text: result }] })
  })] });
  const runtime = await open({
    profiles: [{ id: 'chat', name: 'Pipal', instructions: '', extensions: [], allEnabledExtensions: true }],
    extensions: [reader('pipal.project-read', 'host'), ...(coding ? [reader('pipal.coding', 'workspace')] : [])],
    mockResponse: ctx => ctx.messages.some(message => message.role === 'toolResult') ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('read', {}), { stopReason: 'toolUse' })
  });
  const chat = await runtime.create();
  await runtime.submit(chat.id, 'Read the project.', 'read');
  expect((await settled(runtime, chat.id)).messages.find(message => message.role === 'tool')?.text).toBe(coding ? 'workspace' : 'host');
});

it('keeps request times stable across turns and reopen without changing visible history or custom profiles', async () => {
  const sent: UserMessage[][] = [];
  const options: Partial<RuntimeOptions> = { profiles: [
    { id: 'chat', name: 'Pipal', instructions: '', extensions: [], allEnabledExtensions: true },
    { id: 'custom', name: 'Custom', instructions: '', extensions: [] }
  ], mockResponse: ctx => {
    sent.push(structuredClone(ctx.messages.filter(message => message.role === 'user')));
    return fauxAssistantMessage('Done.');
  } };
  let runtime = await open(options);
  const chat = await runtime.create();
  await runtime.submit(chat.id, 'Latest news?', 'first');
  await settled(runtime, chat.id);
  await runtime.submit(chat.id, 'And now?', 'second');
  const before = await settled(runtime, chat.id);
  await runtime.close();

  runtime = await open({ ...options, dataDir: roots[0] });
  expect((await runtime.get(chat.id)).messages).toEqual(before.messages);
  await runtime.submit(chat.id, 'After reopening?', 'third');
  const after = await settled(runtime, chat.id);
  expect(sent[1][0]).toEqual(sent[0][0]);
  expect(sent[2].slice(0, 2)).toEqual(sent[1]);
  const visible = after.messages.filter(message => message.role === 'user');
  expect(visible.map(message => message.text)).toEqual(['Latest news?', 'And now?', 'After reopening?']);
  for (let i = 0; i < visible.length; i++) {
    const parts = sent[2][i].content;
    expect(Array.isArray(parts) && parts[0]).toEqual({ type: 'text', text: expect.stringContaining(new Date(visible[i].timestamp!).toISOString()) });
  }
  const custom = await runtime.create({ profile: 'custom' });
  await runtime.submit(custom.id, 'Custom input.', 'custom');
  await settled(runtime, custom.id);
  expect(sent.at(-1)?.at(-1)?.content).toBe('Custom input.');
});

it('keeps a migrated workspace approval pending until the user approves it', async () => {
  const { extension, developer, workspaceApproval, calls } = workspaceTool();
  let runtime = await open({ extensions: [extension], profiles: [developer], workspaceApproval, mockResponse: runScript });
  const chat = await runtime.create({ profile: 'developer' });
  await runtime.submit(chat.id, 'pwd', 'before-upgrade');
  const request = await approval(runtime, chat.id);
  await runtime.close();

  runtime = await open({ dataDir: roots[0], extensions: [extension], workspaceApproval, delegationEnabled: false,
    profiles: [{ id: 'chat', name: 'Pipal', instructions: 'Do the task directly.', extensions: [], allEnabledExtensions: true }],
    mockResponse: () => fauxAssistantMessage('Done.') });
  expect((await runtime.get(chat.id)).profile).toBe('chat');
  expect(await approval(runtime, chat.id)).toMatchObject({ taskId: request.taskId, park: request.park });
  expect(calls).toEqual([]);
  await runtime.approveWorkspace(chat.id, request.taskId, true, request.park);
  expect((await settled(runtime, chat.id)).status).toBe('idle');
  expect(calls).toEqual(['pwd']);
});

it('collects an existing specialist after migration without exposing delegation to the unified agent', async () => {
  const { extension, developer, workspaceApproval, calls } = workspaceTool();
  let runtime = await open({ extensions: [extension], profiles: [
    { id: 'chat', name: 'Chat', instructions: '', extensions: [], delegates: ['developer'] }, developer
  ], workspaceApproval, mockResponse: runScript });
  const chat = await runtime.create();
  await runtime.submit(chat.id, 'pwd', 'before-upgrade');
  const child = await delegated(runtime, chat.id);
  const request = await approval(runtime, child);
  await runtime.close();

  const received: string[][] = [];
  runtime = await open({ dataDir: roots[0], extensions: [extension], workspaceApproval, delegationEnabled: false,
    profiles: [{ id: 'chat', name: 'Pipal', instructions: 'Do the task directly.', extensions: [], allEnabledExtensions: true }],
    mockResponse: ctx => { received.push(getCurrentTools(ctx.messages).map(tool => tool.name)); return fauxAssistantMessage('Done.'); } });
  await runtime.approveWorkspace(child, request.taskId, true, request.park);
  expect((await settled(runtime, chat.id)).status).toBe('idle');
  expect(calls).toEqual(['pwd']);
  expect(received.length).toBeGreaterThan(0);
  expect(received.every(names => !names.includes('delegate'))).toBe(true);
});

it('delivers the latest rename to a paused reader of an idle conversation', async () => {
  const runtime = await open();
  const { id } = await runtime.create({ title: 'Original' });
  const stream = runtime.watch(id, AbortSignal.timeout(3000));
  try {
    expect((await stream.next()).value?.title).toBe('Original');
    await runtime.configure(id, { title: 'First rename' });
    await runtime.configure(id, { title: 'Last rename' });
    expect((await stream.next()).value).toMatchObject({ title: 'Last rename', status: 'idle' });
  } finally { await stream.return(undefined); }
});

it('reads search activity saved before versioned metadata and marks unfinished searches interrupted', async () => {
  const searches = [{ id: 'ws_old', status: 'completed', query: 'legacy query' }, { id: 'ws_cut', status: 'running', query: 'cut off' }];
  const sources = [{ title: 'Source', url: 'https://example.org/' }];
  const first = await open({ mockResponse: () => ({ ...fauxAssistantMessage('Answer'), searches, sources }) });
  const { id } = await first.create();
  await first.submit(id, 'Search', 'legacy');
  await settled(first, id);
  await first.close();
  const reopened = await open({ dataDir: roots[0] });
  expect((await reopened.get(id)).messages.at(-1)).toMatchObject({
    searches: [searches[0], { ...searches[1], status: 'interrupted' }], sources, calls: []
  });
  expect((await reopened.sessionInfo(id)).messages.toolCalls).toBe(2);
});

it('caps concurrent runs, aborts explicitly, and releases the slot for a later submission', async () => {
  const runtime = await open({ maxConcurrentRuns: 1 });
  const a = await runtime.create();
  const b = await runtime.create();
  await runtime.submit(a.id, 'a'.repeat(4096), 'one');
  await expect(runtime.submit(a.id, 'Another message', 'new-request')).rejects.toMatchObject({ status: 409 });
  await expect(runtime.submit(b.id, 'b', 'two')).rejects.toMatchObject({ status: 429 });
  await expect(runtime.configure(a.id, { model: a.model })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.configure(a.id, { thinkingLevel: null })).rejects.toMatchObject({ status: 409 });
  await runtime.stop(a.id);
  expect((await runtime.get(a.id)).status).toBe('stopped');
  await runtime.submit(b.id, 'b', 'two');
  expect((await settled(runtime, b.id)).status).toBe('idle');
});

const reviewer = { id: 'reviewer', name: 'Reviewer', model: 'faux/faux-1', instructions: 'Review tasks.', extensions: [] };
const developer = { ...reviewer, id: 'developer', name: 'Developer', delegates: ['reviewer'] };

it('allows another top-level chat while a specialist runs and stops the specialist with its parent', async () => {
  const runtime = await open({
    profiles: [developer, reviewer], delegationEnabled: true, maxConcurrentRuns: 2,
    mockResponse: ctx => {
      const user = ctx.messages.findLast(m => m.role === 'user');
      switch (contentText(user?.content ?? '')) {
        case 'Delegate a review':
          return fauxAssistantMessage(fauxToolCall('delegate', { profile: 'reviewer', task: 'Long review' }), { stopReason: 'toolUse' });
        case 'Long review':
          return fauxAssistantMessage('Reviewing the material. '.repeat(700));
        default:
          return fauxAssistantMessage('Independent reply');
      }
    }
  });
  const parent = await runtime.create({ profile: 'developer' });
  const sibling = await runtime.create({ profile: 'reviewer' });
  await runtime.submit(parent.id, 'Delegate a review', 'delegate');
  let childId: string | undefined;
  for await (const state of runtime.watch(parent.id, AbortSignal.timeout(5_000))) {
    childId = state.liveTools.find(tool => tool.delegation)?.delegation?.conversationId;
    if (childId) break;
  }
  if (!childId) throw new Error('Parent never exposed the running review.');
  let reviewStarted = false;
  for await (const state of runtime.watch(childId, AbortSignal.timeout(5_000))) {
    if (state.partial) { reviewStarted = true; break; }
  }
  expect(reviewStarted).toBe(true);
  await runtime.submit(sibling.id, 'Independent chat', 'sibling');
  expect((await settled(runtime, sibling.id)).messages.at(-1)?.text).toBe('Independent reply');
  const { runId } = await runtime.get(parent.id);
  expect(runId).toBeDefined();
  await runtime.stop(parent.id, runId);
  expect((await runtime.get(parent.id)).status).toBe('stopped');
  expect((await runtime.get(childId)).status).toBe('stopped');
});

it('declines a requested specialist outside the parent profile’s delegate list', async () => {
  const planner = { ...reviewer, id: 'planner', name: 'Planner' };
  const runtime = await open({
    profiles: [developer, reviewer, planner], delegationEnabled: true,
    mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult') ? fauxAssistantMessage('Could not delegate.')
      : fauxAssistantMessage(fauxToolCall('delegate', { profile: 'planner', task: 'Plan this.' }), { stopReason: 'toolUse' })
  });
  const { id } = await runtime.create({ profile: 'developer' });
  await runtime.submit(id, 'Use Planner.', 'denied');
  const state = await settled(runtime, id);
  expect(state.messages.find(m => m.role === 'tool')).toMatchObject({ name: 'delegate', failed: true });
  expect(state.messages.at(-1)?.text).toBe('Could not delegate.');
});

it('omits the delegate tool when the host disables delegation for a configured parent', async () => {
  let offered: string[] | undefined;
  const runtime = await open({
    profiles: [developer, reviewer], delegationEnabled: false,
    mockResponse: ctx => {
      offered = getCurrentTools(ctx.messages).map(tool => tool.name);
      return fauxAssistantMessage('Working alone.');
    }
  });
  const { id } = await runtime.create({ profile: 'developer' });
  await runtime.submit(id, 'Do the review.', 'solo');
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Working alone.');
  expect(offered).not.toContain('delegate');
});

it('keeps delegation one level deep and reports an unanswered specialist to the parent', async () => {
  const runtime = await open({
    profiles: [developer, { ...reviewer, delegates: ['developer'], maxTurns: 1 }], delegationEnabled: true,
    mockResponse: ctx => {
      if (ctx.messages.some(m => m.role === 'toolResult')) return fauxAssistantMessage('Review ended.');
      const user = ctx.messages.findLast(m => m.role === 'user');
      const target = contentText(user?.content ?? '') === 'Review this.' ? 'developer' : 'reviewer';
      return fauxAssistantMessage(fauxToolCall('delegate', { profile: target, task: 'Review this.' }), { stopReason: 'toolUse' });
    }
  });
  const { id } = await runtime.create({ profile: 'developer' });
  await runtime.submit(id, 'Get a second opinion.', 'nested');
  const parent = await settled(runtime, id);
  const result = parent.messages.find(m => m.role === 'tool');
  expect(result).toMatchObject({ name: 'delegate', failed: true, delegation: { profile: 'reviewer' } });
  const child = await runtime.get(result!.delegation!.conversationId);
  expect(child.status).toBe('failed');
  expect(child.messages.find(m => m.role === 'tool')).toMatchObject({ name: 'delegate', failed: true });
  // The task "Review this." occurs only in the delegate's transcript and tool arguments.
  expect(await runtime.search('this')).toEqual([]);
});

it('inherits profile effort at creation and allows an explicit provider default', async () => {
  const profile = { id: 'plain', name: 'Plain', model: 'faux/faux-1', instructions: '', extensions: [], thinkingLevel: 'off' as const };
  const runtime = await open({ profiles: [profile] });
  expect(runtime.profiles[0].thinkingLevel).toBe('off');
  expect((await runtime.create()).thinkingLevel).toBe('off');
  const chosen = await runtime.create({ thinkingLevel: null });
  expect(chosen.thinkingLevel).toBeNull();
  expect((await runtime.configure(chosen.id, { profile: 'plain' })).thinkingLevel).toBe('off');
});

it.each([false, true])('gives capable profiles a larger turn budget and respects explicit caps, unified: %s', async unified => {
  const { extension, workspaceApproval } = workspaceTool();
  const capable = unified ? { ...developer, id: 'unified', allEnabledExtensions: true } : developer;
  const profiles = [capable, reviewer, { ...capable, id: 'limited', maxTurns: 3 }];
  const options = { profiles, extensions: [extension], workspaceApproval };
  let runtime = await open(options);
  const original = await runtime.create({ profile: capable.id });
  const ordinary = await runtime.create({ profile: 'reviewer' });
  const limited = await runtime.create({ profile: 'limited' });
  const reapplied = await runtime.create({ profile: capable.id });
  await runtime.close();
  const dataDir = roots[0];
  runtime = await open({ ...options, dataDir, maxTurns: 7 });
  await runtime.configure(reapplied.id, { profile: capable.id });
  await runtime.submit(original.id, 'Hello', 'existing');
  await settled(runtime, original.id);
  await runtime.close();

  const providers = modelRegistry({ dataDir });
  const harness = await Harness.open(await openNodeSqliteStorage(join(dataDir, 'durable.sqlite')), {
    models: providers.models, registry: createRegistry()
  }, BACKGROUND_CONTEXT);
  try {
    const budgets = await Promise.all([original, ordinary, limited, reapplied].map(async chat =>
      (await harness.snapshot(AgentDoc, Number(chat.id) as ConversationId, BACKGROUND_CONTEXT))?.maxTurns));
    expect(budgets).toEqual([50, 20, 3, 7]);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await providers.close();
  }
});

it('reports a run that its wall-clock deadline ended as a failure, in the chat and in its routine', async () => {
  using setTimer = vi.spyOn(routineSchedule, 'wallClockTimer');
  const runtime = await open({ runTimeoutMs: 120 });
  const { id } = await runtime.create();
  const timerCalls = setTimer.mock.calls.length;
  await runtime.submit(id, 'a'.repeat(4096), 'long');
  expect(setTimer.mock.calls.slice(timerCalls).some(([, delayMs, { background }]) =>
    background && delayMs > 0 && delayMs <= 120)).toBe(true);
  expect(await settled(runtime, id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  // The chat's next message clears the marker, so a run the user stops reports a stop.
  await runtime.submit(id, 'a'.repeat(4096), 'stopped');
  await runtime.stop(id);
  const stopped = await runtime.get(id);
  expect([stopped.status, stopped.error]).toEqual(['stopped', undefined]);
  const localTime = new Date(Date.now() + 250).toISOString().slice(0, -1);
  await runtime.routines.create(id, { name: 'Long', prompt: 'a'.repeat(4096), schedule: { kind: 'once', timezone: 'UTC', localTime } });
  await vi.waitFor(async () => expect(await runtime.routines.list(id))
    .toMatchObject([{ state: 'finished', revision: 2, lastRun: { status: 'failed', reason: 'time limit reached' } }]), { timeout: 5000 });
  expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
});

it('gives a streaming reply one finishing window and resumes from its saved text and completed tools after a restart', async () => {
  const clock = manualClock();
  const { extension, developer, workspaceApproval, calls } = workspaceTool();
  let resumedPrompt = '';
  const options: Partial<RuntimeOptions> = {
    extensions: [extension], profiles: [developer], workspaceApproval, clock, runTimeoutMs: 120_000,
    mockResponse: ctx => {
      if (!ctx.messages.some(message => message.role === 'toolResult')) {
        return fauxAssistantMessage(fauxToolCall('bash', { command: 'create patch' }), { stopReason: 'toolUse' });
      }
      const users = ctx.messages.filter(message => message.role === 'user');
      if (users.length === 1) return fauxAssistantMessage('Here is the patch.\n' + '+more patch text\n'.repeat(1000));
      resumedPrompt = contentText(users.at(-1)!.content);
      return fauxAssistantMessage('Remaining patch lines.');
    }
  };
  let runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await expect(runtime.resume(id, '1')).rejects.toMatchObject({ status: 409 });
  await runtime.submit(id, 'Make a patch.', 'patch');
  await until(runtime, id, 'partial patch', state => state.partial.includes('Here is the patch.') || undefined);
  await clock.advance(120_000);
  expect((await runtime.get(id)).status).toBe('running');
  await clock.advance(90_000);
  const failed = await settled(runtime, id);
  expect(failed).toMatchObject({ status: 'failed', error: 'time limit reached', resumableRunId: expect.any(String) });
  const partial = failed.messages.at(-1)!.text;
  expect(partial).toContain('Here is the patch.');
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  const run = failed.resumableRunId!;
  expect((await runtime.get(id)).resumableRunId).toBe(run);
  await runtime.configure(id, { archived: true });
  await expect(runtime.resume(id, run)).rejects.toMatchObject({ status: 409 });
  await runtime.configure(id, { archived: false });
  const [first, duplicate] = await Promise.all([runtime.resume(id, run), runtime.resume(id, run)]);
  expect(first).toEqual(duplicate);
  const done = await settled(runtime, id);
  expect(done.status).toBe('idle');
  expect(done.resumableRunId).toBeUndefined();
  expect(done.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['Make a patch.', 'Resume response']);
  expect(done.messages.at(-1)?.text).toBe('Remaining patch lines.');
  expect(resumedPrompt).toContain(JSON.stringify(partial));
  expect(await runtime.search('resume')).toMatchObject([{ id, snippet: 'Resume response' }]);
  expect(await runtime.search('interrupted')).toEqual([]);
  expect(calls).toEqual(['create patch']);
  expect(await runtime.resume(id, run)).toEqual(first);
});

it('warns with time to publish and reserves a resumable final answer after completed tool rounds', async () => {
  const { extension, developer, workspaceApproval, calls } = workspaceTool();
  const options: Partial<RuntimeOptions> = {
    extensions: [extension], profiles: [developer], workspaceApproval, maxTurns: 3,
    mockResponse: ctx => {
      const tools = getCurrentTools(ctx.messages);
      const prompt = getCurrentSystemPrompt(ctx.messages);
      const completed = ctx.messages.filter(message => message.role === 'toolResult').length;
      if (contentText(ctx.messages.findLast(message => message.role === 'user')!.content).includes('Continue the previous request')) {
        expect(tools.map(tool => tool.name)).toContain('bash');
        expect(completed).toBe(2);
        return fauxAssistantMessage('Verified the saved result.');
      }
      if (!tools.length) {
        expect(prompt).toContain('Give your final answer now');
        return fauxAssistantMessage('The patch is ready. Tests remain pending.');
      }
      expect(prompt).toContain(completed === 0 ? '2 tool rounds left' : '1 tool round left');
      return fauxAssistantMessage(fauxToolCall('bash', { command: completed === 0 ? 'prepare' : 'publish' }), { stopReason: 'toolUse' });
    }
  };
  let runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Make a patch.', 'patch');
  const closeout = await settled(runtime, id);
  expect(closeout).toMatchObject({ status: 'idle', resumableRunId: expect.any(String) });
  expect(closeout.messages.at(-1)?.text).toContain('Tests remain pending');
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.resume(id, closeout.resumableRunId!);
  const done = await settled(runtime, id);
  expect(done.messages.at(-1)?.text).toBe('Verified the saved result.');
  expect(done.resumableRunId).toBeUndefined();
  expect(calls).toEqual(['prepare', 'publish']);
});

it('blocks tools requested in a forced final answer and invalidates the resume button after another input', async () => {
  const { extension, developer, workspaceApproval, calls } = workspaceTool();
  const runtime = await open({
    extensions: [extension], profiles: [developer], workspaceApproval, maxTurns: 2,
    mockResponse: ctx => {
      const user = ctx.messages.findLast(message => message.role === 'user');
      if (contentText(user?.content ?? '') === 'Done') return fauxAssistantMessage('Done.');
      return fauxAssistantMessage(fauxToolCall('bash', { command: 'work' }), { stopReason: 'toolUse' });
    }
  });
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Work', 'work');
  const failed = await settled(runtime, id);
  expect(failed).toMatchObject({ status: 'failed', error: 'turn limit', resumableRunId: expect.any(String) });
  expect(calls).toEqual(['work']);
  await runtime.submit(id, 'Done', 'other');
  expect((await settled(runtime, id)).resumableRunId).toBeUndefined();
  await expect(runtime.resume(id, failed.resumableRunId!)).rejects.toMatchObject({ status: 409 });
});

it('resumes an exhausted one-round tool budget from its saved tool result', async () => {
  const { extension, developer, workspaceApproval, calls } = workspaceTool();
  const runtime = await open({ extensions: [extension], profiles: [developer], workspaceApproval, maxTurns: 1,
    mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult') ? fauxAssistantMessage('Resumed.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'prepare' }), { stopReason: 'toolUse' }) });
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'Prepare', 'one');
  const failed = await settled(runtime, id);
  expect(failed.error).toBe('turn limit');
  await runtime.resume(id, failed.resumableRunId!);
  expect((await settled(runtime, id)).messages.at(-1)?.text).toBe('Resumed.');
  expect(calls).toEqual(['prepare']);
});

it('checks the current profile policy when a formerly permitted tool executes after restart', async () => {
  let calls = 0;
  const extension = defineExtension({ name: 'pipal.test', tools: [defineTool({
    name: 'count', description: 'Return the count.', parameters: obj({}),
    execute: async () => { calls++; return { output: [{ type: 'text', text: '42' }] }; }
  })] });
  const profile = { id: 'test', name: 'Test', model: 'faux/faux-1', instructions: '', extensions: [extension.name] };
  const first = await open({ profiles: [profile], extensions: [extension] });
  const { id } = await first.create();
  await first.close();
  const second = await open({
    dataDir: roots[0], profiles: [{ ...profile, extensions: [] }], extensions: [extension],
    mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult')
      ? fauxAssistantMessage('Finished.')
      : fauxAssistantMessage(fauxToolCall('count', {}), { stopReason: 'toolUse' })
  });
  await second.submit(id, 'Call the counter.', 'count');
  const state = await settled(second, id);
  expect(calls).toBe(0);
  expect(state.messages.find(m => m.role === 'tool')).toMatchObject({ failed: true });
});

it('checks tool permission again when Pi wakes an invocation parked before restart', async () => {
  let woke = false;
  const params = obj({});
  const extension = defineExtension({ name: 'pipal.park', tools: [defineTool<typeof params, never, { ready: boolean }>({
    name: 'park', description: 'Pause before returning.', parameters: params, replay: 'safe',
    async execute(_args, api) {
      if (api.checkpoint) { woke = true; return {}; }
      return { kind: 'sleep', checkpoint: { ready: true }, until: api.now() + 350 };
    }
  })] });
  const profile = { id: 'test', name: 'Test', model: 'faux/faux-1', instructions: '', extensions: [extension.name] };
  const options: Partial<RuntimeOptions> = {
    extensions: [extension], profiles: [profile], mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult')
      ? fauxAssistantMessage('Finished.') : fauxAssistantMessage(fauxToolCall('park', {}), { stopReason: 'toolUse' })
  };
  const first = await open(options);
  const { id } = await first.create();
  await first.submit(id, 'Start.', 'park');
  let sleeping = false;
  for await (const state of first.watch(id, AbortSignal.timeout(3000))) {
    if (state.liveTools.some(tool => tool.status === 'sleeping')) { sleeping = true; break; }
  }
  expect(sleeping).toBe(true);
  await first.close();
  const second = await open({ ...options, dataDir: roots[0], profiles: [{ ...profile, extensions: [] }] });
  const state = await settled(second, id);
  expect(woke).toBe(false);
  expect(state.messages.find(m => m.role === 'tool')).toMatchObject({ failed: true });
});

it('pages a transcript larger than the live window in chronological order without gaps', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('ok') });
  const { id } = await runtime.create();
  const inputs = Array.from({ length: 53 }, (_, i) => `Message ${i}`);
  for (const [i, text] of inputs.entries()) {
    await runtime.submit(id, text, String(i));
    await settled(runtime, id);
  }
  const last = await runtime.get(id);
  expect(last.before).toBeDefined();
  const transcript = [...last.messages];
  let before = last.before;
  while (before !== undefined) {
    const page = await runtime.history(id, before);
    before = page.before;
    transcript.unshift(...page.messages);
  }
  expect(transcript.filter(m => m.role === 'user').map(m => m.text)).toEqual(inputs);
  expect(new Set(transcript.map(m => m.id)).size).toBe(transcript.length);
  const info = await runtime.sessionInfo(id);
  expect(info.messages).toEqual({ total: inputs.length * 2 + 1, user: inputs.length, assistant: inputs.length, toolCalls: 0, toolResults: 0 });
  expect(last.contextWindow.source).toBe('reported');
  expect(last.contextWindow.used).toBeGreaterThan(0);
  expect(last.contextWindow.used).toBeLessThan(info.tokens.total);
  expect(last.contextWindow.limit).toBeGreaterThan(last.contextWindow.used);
});

it('reports session info for a saved conversation including cached tokens and tool spend', async () => {
  const extension = defineExtension({ name: 'test.usage', tools: [defineTool({
    name: 'meter', description: 'Run a metered tool.', parameters: obj({}),
    execute: async () => ({
      output: [{ type: 'text', text: 'ok' }],
      usage: { input: 3, cacheRead: 10, cacheWrite: 7, output: 1, totalTokens: 21,
        cost: { input: 0.1, output: 0.1, cacheRead: 0.1, cacheWrite: 0.1, total: 0.4 } }
    })
  })] });
  const runtime = await open({
    extensions: [extension], profiles: [{ id: 'test', name: 'Test', model: 'faux/faux-1', instructions: '', extensions: [extension.name] }],
    mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult') ? { ...fauxAssistantMessage('ok'), durationMs: 17 }
      : { ...fauxAssistantMessage(fauxToolCall('meter', {}), { stopReason: 'toolUse' }), durationMs: 31 }
  });
  const { id } = await runtime.create();
  expect(await runtime.sessionInfo(id)).toMatchObject({
    id, storage: join(roots[0], 'durable.sqlite'), messages: { total: 0 }, timing: { modelMs: 0, toolMs: 0 }, tokens: { total: 0 }, cost: 0
  });
  await runtime.submit(id, 'Run the meter.', 'meter');
  await settled(runtime, id);
  const info = await runtime.sessionInfo(id);
  expect(info.messages).toEqual({ total: 5, user: 1, assistant: 2, toolCalls: 1, toolResults: 1 });
  expect(info.timing.modelMs).toBe(48);
  expect(info.timing.toolMs).toBeGreaterThanOrEqual(0);
  expect(info.cost).toBe(0.4);
  expect(info.models).toHaveLength(1);
  const model = info.models[0];
  expect(model).toMatchObject({ model: 'faux/faux-1', cost: 0 });
  expect(info.tokens.cached).toBe(model.cached + 10);
  expect(info.tokens.uncached).toBe(model.input + model.cacheWrite + 10);
  expect(info.tokens.input).toBe(info.tokens.uncached + info.tokens.cached);
  expect(info.tokens.total).toBe(info.tokens.input + info.tokens.output);
});

it('marks activity durations unknown when a stored message lacks timing', async () => {
  const runtime = await open({
    // Pi leaves duration absent for responses with timestamps predating the stream.
    mockResponse: ctx => ctx.messages.some(m => m.role === 'toolResult') ? { ...fauxAssistantMessage('ok'), durationMs: 9 }
      : fauxAssistantMessage(fauxToolCall('missing', {}), { stopReason: 'toolUse', timestamp: 1 })
  });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Try the tool.', 'missing');
  await settled(runtime, id);
  expect(await runtime.sessionInfo(id)).toMatchObject({
    messages: { assistant: 2, toolResults: 1 }, timing: { modelMs: null, toolMs: expect.any(Number) }
  });
});

it('retrieves remembered questions from transcripts saved before the first search', async () => {
  const corpus = [
    {
      title: 'Monday notes', text: 'Restore the backup into a private directory. Stop the host before extracting the archive.',
      questions: ['Where did we discuss restoring the backup?', 'When should I stop the host?', 'extract archives']
    },
    {
      title: 'Lunch break', text: 'The browser reconnects over server-sent events. Slow consumers receive a replacement snapshot.',
      questions: ['How does the browser reconnect?', 'server sent events', 'What happens to slow consumers?']
    },
    {
      title: 'July conversation', text: 'The kitchen tap needs a replacement washer. The plumber is coming Thursday afternoon.',
      questions: ['Which washer fits the kitchen tap?', 'when is the plumber coming?', 'Thursday afternoon']
    },
    {
      title: 'Follow up', text: 'Pick up the Kyoto rail passes at the station. The hotel holds luggage until check-in.',
      questions: ['Where are the rail passes?', 'Which hotel holds luggage?', 'Kyoto station']
    }
  ];
  const first = await open({ mockResponse: () => fauxAssistantMessage('Saved for later.') });
  for (const item of corpus) {
    const chat = await first.create({ title: item.title });
    await first.submit(chat.id, item.text, 'notes');
    await settled(first, chat.id);
  }
  await first.close();
  const runtime = await open({ dataDir: roots[0], mockResponse: () => fauxAssistantMessage('Use the silver padlock.') });
  for (const item of corpus) {
    for (const question of item.questions) {
      const results = await runtime.search(question);
      expect(results[0]?.title, question).toBe(item.title);
      expect(item.text).toContain(results[0].snippet);
    }
  }
  const titleOnly = await runtime.search('NDAY NO');
  expect(titleOnly[0]).toMatchObject({ title: 'Monday notes', snippet: null });
  const id = titleOnly[0].id;
  await runtime.submit(id, 'How do we secure the gate?', 'follow-up');
  await settled(runtime, id);
  const [a, b] = await Promise.all([runtime.search('padlock'), runtime.search('padlock')]);
  expect(a).toEqual(b);
  expect(a).toMatchObject([{ id, snippet: 'Use the silver padlock.' }]);
  await runtime.configure(id, { archived: true });
  expect(await runtime.search('padlock')).toEqual([]);
  expect(await runtime.search('padlock', true)).toEqual([{ ...a[0], archived: true }]);
  await runtime.configure(id, { archived: false, title: 'New title' });
  expect(await runtime.search('padlock')).toMatchObject([{ title: 'New title' }]);
  expect(await runtime.search('NDAY NO')).toEqual([]);
  expect(await runtime.search('")):*')).toEqual([]);
});

it('retains idle Pi contexts for one minute', async () => {
  using harnessOpen = vi.spyOn(Harness, 'open');
  await open();
  expect(harnessOpen).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    settings: expect.objectContaining({ contextRetentionMs: 60_000 })
  }), BACKGROUND_CONTEXT);
});

it('reads transcripts only for chats with new entries since the last search', async () => {
  using harnessOpen = vi.spyOn(Harness, 'open');
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Saved.') });
  const { id } = await runtime.create();
  const other = await runtime.create();
  await runtime.submit(id, 'Original message', 'original');
  await settled(runtime, id);
  await runtime.submit(other.id, 'Unrelated message', 'unrelated');
  await settled(runtime, other.id);

  const harness = await harnessOpen.mock.results[0].value;
  const chat = await harness.conversation(Number(id) as ConversationId, BACKGROUND_CONTEXT);
  using conversation = vi.spyOn(harness, 'conversation');
  using entries = vi.spyOn(Object.getPrototypeOf(chat) as Conversation, 'entries');
  const original = await runtime.search('original');
  expect(original).toMatchObject([{ id }]);
  expect(conversation).toHaveBeenCalledTimes(2);
  expect(entries).toHaveBeenCalledTimes(2);

  conversation.mockClear();
  entries.mockClear();
  expect(await runtime.search('original')).toEqual(original);
  expect(conversation).not.toHaveBeenCalled();
  expect(entries).not.toHaveBeenCalled();

  await runtime.submit(id, 'Look for the lighthouse', 'follow-up');
  await settled(runtime, id);
  conversation.mockClear();
  entries.mockClear();
  expect(await runtime.search('lighthouse')).toMatchObject([{ id, snippet: 'Look for the lighthouse' }]);
  expect(conversation).toHaveBeenCalledExactlyOnceWith(Number(id), BACKGROUND_CONTEXT);
  expect(entries).toHaveBeenCalledTimes(1);
});

it('keeps snippet winners in rank order when the best match was indexed later', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Saved.') });
  const older = await runtime.create({ title: 'Network notes' });
  const weak = 'We can reconnect after a network error.';
  await runtime.submit(older.id, weak, 'older');
  await settled(runtime, older.id);
  expect(await runtime.search('reconnect')).toMatchObject([{ id: older.id, snippet: weak }]);
  const newer = await runtime.create({ title: 'Test notes' });
  const strong = 'Reconnect reconnect reconnect reconnect reconnect.';
  await runtime.submit(newer.id, strong, 'newer');
  await settled(runtime, newer.id);
  const both = await runtime.search('reconnect');
  expect(both).toMatchObject([
    { id: newer.id, snippet: strong },
    { id: older.id, snippet: weak }
  ]);
  await runtime.configure(newer.id, { archived: true });
  expect(await runtime.search('reconnect')).toEqual([both[1]]);
});

it('uses the winning row for a single chat with multiple matching messages', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Saved.') });
  const { id } = await runtime.create({ title: 'Network notes' });
  await runtime.submit(id, 'Reconnect following a network error.', 'first');
  await settled(runtime, id);
  const winner = 'Reconnect reconnect reconnect reconnect.';
  await runtime.submit(id, winner, 'second');
  await settled(runtime, id);
  expect(await runtime.search('reconnect')).toMatchObject([{ id, snippet: winner }]);
});

it('indexes visible text files and caps excerpts, keeping model-only attachment inputs out of search', async () => {
  const runtime = await open({ mockResponse: () => fauxAssistantMessage('Thanks.') });
  const { id } = await runtime.create();
  const file = { id: 'doc', name: 'sample.pdf', mimeType: 'application/pdf', parts: [{ type: 'text' as const, text: 'extractedsecret' }] };
  await runtime.submit(id, 'See my attachment', 'files', { ids: [file.id], prepare: async () => [file] }, [{ name: 'notes.txt', text: 'n'.repeat(600) + ' tailword' }]);
  await settled(runtime, id);
  expect(await runtime.search('extractedsecret')).toEqual([]);
  expect(await runtime.search('notes')).toMatchObject([{ id }]);
  expect((await runtime.search('nnnn'))[0].snippet?.length).toBeLessThanOrEqual(240);
  expect((await runtime.search('tailword'))[0].snippet).toContain('tailword');
});

it('offers delegation and gated project actions only to direct model calls', async () => {
  const { extension, developer, workspaceApproval } = workspaceTool();
  const inspect = defineExtension({ name: 'test.inspect', tools: [defineTool({
    name: 'inspect_tools', description: 'List the tools a script can call.', parameters: obj({}),
    async execute(_args, api, ctx) {
      const agent = await api.agent(ctx);
      return { output: [{ type: 'text', text: JSON.stringify(agent.callable.map(tool => tool.name)) }] };
    }
  })] });
  const runtime = await open({
    extensions: [extension, inspect], workspaceApproval,
    profiles: [{ ...developer, extensions: [extension.name, inspect.name], delegates: ['reviewer'] }, reviewer],
    mockResponse: ctx => {
      if (ctx.messages.at(-1)?.role === 'toolResult') return fauxAssistantMessage('Done.');
      expect(getCurrentTools(ctx.messages).map(tool => tool.name)).toEqual(expect.arrayContaining(['bash', 'delegate']));
      return fauxAssistantMessage(fauxToolCall('inspect_tools', {}), { stopReason: 'toolUse' });
    }
  });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Inspect tools.', 'inspect');
  const output = (await settled(runtime, id)).messages.find(msg => msg.role === 'tool')?.text ?? '';
  expect(JSON.parse(output)).toContain('inspect_tools');
  expect(JSON.parse(output)).not.toContain('bash');
  expect(JSON.parse(output)).not.toContain('delegate');
});

it('requires a decision per workspace command and skips it only for the authorized chat and scope', async () => {
  let calls = 0;
  const extension = defineExtension({ name: 'test.workspace', tools: [defineTool({
    name: 'bash', description: 'Run a command in the test workspace.', parameters: obj({}),
    replay: 'unsafe',
    async execute() { calls++; return {}; }
  })] });
  const options: Partial<RuntimeOptions> = {
    extensions: [extension],
    profiles: [{ id: 'developer', name: 'Developer', model: 'faux/faux-1', instructions: '', extensions: [extension.name] }],
    workspaceApproval: { scope: 'workspace-a', extensions: [extension.name] },
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('bash', {}), { stopReason: 'toolUse' })
  };
  let runtime = await open(options);
  const { id } = await runtime.create();
  const other = (await runtime.create({ yolo: true })).id;
  await runtime.submit(id, 'Run a command.', 'ask');
  const request = await approval(runtime, id);
  expect(request.park).toBe(1);
  expect(calls).toBe(0);
  await expect(runtime.approveWorkspace(other, request.taskId, true, request.park)).rejects
    .toMatchObject({ status: 409, message: 'This workspace action is no longer awaiting approval.' });
  // A decision for a park the call does not sleep on, such as the bare key of an earlier build, decides nothing.
  for (const park of [0, 2]) {
    await expect(runtime.approveWorkspace(id, request.taskId, true, park)).rejects
      .toMatchObject({ status: 409, message: 'This workspace request changed. Review the current request.' });
  }
  await expect(runtime.configure(id, { yolo: true })).rejects.toMatchObject({ status: 409 });
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  expect(await approval(runtime, id)).toEqual(request);
  expect(calls).toBe(0);
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(calls).toBe(1);

  await runtime.submit(id, 'Run another command.', 'deny');
  await decide(runtime, id, false);
  expect((await settled(runtime, id)).messages.findLast(msg => msg.role === 'tool')).toMatchObject({ failed: true });
  expect(calls).toBe(1);

  await runtime.submit(other, 'Run a command.', 'yolo');
  await settled(runtime, other);
  expect(calls).toBe(2);
  expect((await runtime.get(other)).yolo).toBe(true);
  await runtime.close();

  const reopened = await open({ ...options, dataDir: roots[0], workspaceApproval: { ...options.workspaceApproval!, scope: 'workspace-b' } });
  expect((await reopened.get(other)).yolo).toBeUndefined();
  await reopened.submit(other, 'Run in the replacement workspace.', 'new-scope');
  await decide(reopened, other, false);
  await settled(reopened, other);
  expect(calls).toBe(2);
}, 15_000);

it('upgrades a saved chat at its next message, keeping its selection, adding grants and dropping ungranted workspace tools', async () => {
  const keep = defineExtension({ name: 'test.keep', tools: [defineTool({ name: 'keep', description: 'Keep.', parameters: obj({}), execute: async () => ({}) })] });
  const { extension: shell, workspaceApproval } = workspaceTool();
  const profile = (id: string, instructions: string, extensions: string[], delegates?: string[]) =>
    ({ id, name: id, model: 'faux/faux-1', instructions, extensions, ...(delegates && { delegates }) });
  const old = await open({ extensions: [keep, shell], profiles: [
    profile('chat', 'Old chat.', [keep.name], ['reviewer']), profile('reviewer', 'Review.', []), profile('sysadmin', 'Old admin.', [keep.name, shell.name])
  ] });
  const chat = (await old.create({ profile: 'chat' })).id;
  const admin = (await old.create({ profile: 'sysadmin' })).id;
  const edited = (await old.create({ profile: 'chat' })).id;
  await old.close();
  // An earlier build replaced a saved list with an edit of the empty host default.
  await storeAgentChange(roots[0], edited, { extensions: { add: [webArtifactsExtension] } });
  const offered = new Map<string, string[]>();
  const prompts = new Map<string, string>();
  const runtime = await open({
    dataDir: roots[0], extensions: [keep, webArtifactsExtension, shell], workspaceApproval, profiles: [
      profile('chat', 'New chat.', [keep.name, webArtifactsExtension.name], ['reviewer']), profile('reviewer', 'Review.', []),
      profile('sysadmin', 'New admin.', [keep.name])
    ],
    mockResponse: ctx => {
      const text = contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '');
      offered.set(text, getCurrentTools(ctx.messages).map(tool => tool.name).toSorted());
      prompts.set(text, getCurrentSystemPrompt(ctx.messages));
      return fauxAssistantMessage('ok');
    }
  });
  for (const [id, text] of [[chat, 'first'], [chat, 'second'], [admin, 'admin'], [edited, 'edited']]) {
    await runtime.submit(id, text, text);
    await settled(runtime, id);
  }
  const chatTools = ['delegate', 'keep', 'publish_web_artifact', 'read_web_artifact'];
  expect([offered.get('first'), offered.get('second'), offered.get('edited')]).toEqual([chatTools, chatTools, chatTools]);
  expect(offered.get('admin')).toEqual(['keep']);
  expect(prompts.get('first')).toContain('New chat.\n\nYou can delegate a self-contained task to these specialist profiles: reviewer.');
  expect(prompts.get('admin')).toContain('New admin.');
  expect(prompts.get('admin')).not.toContain('Old admin.');
});

it('pauses the run deadline while a workspace action waits for the user, also across a restart', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const clock = manualClock();
  const options: Partial<RuntimeOptions> = {
    extensions: [extension], profiles: [developer], workspaceApproval, clock, runTimeoutMs: 60_000, mockResponse: runScript
  };
  let runtime = await open(options);
  const { id } = await runtime.create();
  const status = async () => (await runtime.get(id)).status;
  // The deadline passes while the call waits, and its check leaves the call waiting.
  await runtime.submit(id, 'quick', 'quick');
  const quick = await approval(runtime, id);
  await clock.advance(120_000);
  expect(await runtime.get(id)).toMatchObject({ status: 'running', liveTools: [{ approval: { taskId: quick.taskId } }] });
  await runtime.approveWorkspace(id, quick.taskId, true, quick.park);
  expect((await settled(runtime, id)).status).toBe('idle');
  // After the decision, the run has the time it had left when it asked, and then the deadline stops it.
  await runtime.submit(id, 'slow', 'slow');
  const slow = await approval(runtime, id);
  await clock.advance(30_000);
  await runtime.approveWorkspace(id, slow.taskId, true, slow.park);
  await running(runtime, id);
  await clock.advance(59_000);
  expect(await status()).toBe('running');
  await clock.advance(1_000);
  expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  // The time Pipal was down counts as waiting.
  await runtime.submit(id, 'restart', 'restart');
  const parked = await approval(runtime, id);
  const previousRun = (await runtime.get(id)).runId!;
  await runtime.close();
  await clock.advance(120_000);
  runtime = await open({ ...options, dataDir: roots[0] });
  expect(await runtime.get(id)).toMatchObject({ status: 'running', liveTools: [{ approval: { taskId: parked.taskId } }] });
  await runtime.approveWorkspace(id, parked.taskId, true, parked.park);
  expect((await settled(runtime, id)).status).toBe('idle');
  // Stop ends a call that waits for the user.
  await runtime.submit(id, 'stop', 'stop');
  const stopped = await approval(runtime, id);
  const currentRun = (await runtime.get(id)).runId!;
  expect(currentRun).toBeTruthy();
  expect(currentRun).not.toBe(previousRun);
  await runtime.stop(id, previousRun);
  expect(await runtime.get(id)).toMatchObject({ status: 'running', runId: currentRun, liveTools: [{ approval: stopped }] });
  await runtime.stop(id, currentRun);
  expect(await status()).toBe('stopped');
  await expect(runtime.approveWorkspace(id, stopped.taskId, true, stopped.park)).rejects.toMatchObject({ status: 409 });
  expect(calls).toEqual(['quick', 'slow', 'restart']);
}, 15_000);

it('leaves a run that waits for a workspace decision out of the concurrent run limit', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const runtime = await open({
    maxConcurrentRuns: 1, clock: manualClock(), extensions: [extension], profiles: [developer], workspaceApproval, mockResponse: runScript
  });
  const waiting = (await runtime.create()).id;
  // The YOLO chat's command runs until it is stopped, so that chat holds the only run slot.
  const busy = (await runtime.create({ yolo: true })).id;
  const third = (await runtime.create()).id;
  await runtime.submit(waiting, 'pwd', 'pwd');
  const request = await approval(runtime, waiting);
  await runtime.submit(busy, 'slow', 'slow');
  await running(runtime, busy);
  await expect(runtime.submit(third, 'hello', 'hello')).rejects.toMatchObject({ status: 429 });
  await runtime.stop(busy);
  await runtime.approveWorkspace(waiting, request.taskId, true, request.park);
  expect((await settled(runtime, waiting)).status).toBe('idle');
  expect(calls).toEqual(['slow', 'pwd']);
}, 15_000);

it('shows hidden and direction-changing characters as escapes and keeps reviewed arguments out of the result', async () => {
  const { extension, developer, details, workspaceApproval } = workspaceTool();
  const runtime = await open({ extensions: [extension], profiles: [developer], workspaceApproval, mockResponse: runScript });
  const { id } = await runtime.create();
  const hidden = [0x202e, 0x2066, 0x2069, 0x200b, 0xa0, 0x2028, 0x3000, 0xfeff, 0x85, 0x7f];
  const command = `npm test ${String.fromCharCode(...hidden)}# cleanup`;
  await runtime.submit(id, command, 'hidden');
  const request = await approval(runtime, id);
  expect(request.hiddenCharacters).toBe(true);
  expect(JSON.parse(request.arguments)).toEqual({ command });
  expect(request.arguments).toMatch(/^[\x20-\x7e\n]*$/);
  for (const code of hidden) expect(request.arguments).toContain('\\' + 'u' + code.toString(16).padStart(4, '0'));
  await runtime.approveWorkspace(id, request.taskId, false, request.park);
  await settled(runtime, id);
  await runtime.submit(id, 'git status', 'plain');
  const plain = await approval(runtime, id);
  expect(plain).toEqual({ taskId: plain.taskId, park: 1, arguments: JSON.stringify({ command: 'git status' }, null, 2) });
  await runtime.approveWorkspace(id, plain.taskId, true, plain.park);
  await settled(runtime, id);
  expect(details).toEqual([{}, {}]);
}, 15_000);

it('updates an idle chat stream when its SSH binding disappears and releases the binding subscription', async () => {
  const { extension, developer, workspaceApproval } = workspaceTool();
  const observers = new Set<() => void>();
  const binding = { ...workspaceApproval, projects: [{ id: 'app', directory: '/app', scope: 'ssh-app' }] };
  let online = true;
  const locations: WorkspaceLocations = {
    settings: () => ({ revision: 1, enabled: ['ssh'], defaultLocation: 'ssh', locations: [{ id: 'ssh' }] }),
    binding: id => id === 'ssh' && online ? binding : undefined,
    save: async () => { throw new Error('Unexpected settings write.'); },
    subscribe(notify) { observers.add(notify); return () => { observers.delete(notify); }; }
  };
  const options = { extensions: [extension], profiles: [developer], workspaceApproval: { ...workspaceApproval, locations } };
  const runtime = await open(options);
  const { id } = await runtime.create({ location: 'ssh', project: 'app' });
  const stream = follow(runtime, id);
  try {
    const first = await stream.until('original binding', state => state);
    expect(first.workspaceUnavailable).toBeUndefined();
    online = false;
    for (const notify of observers) notify();
    expect(await stream.until('connection loss', state => state.workspaceUnavailable && state))
      .toMatchObject({ status: 'idle', location: 'ssh', project: 'app', messages: [] });
    online = true;
    for (const notify of observers) notify();
    expect(await stream.until('connection recovery', state => state.workspaceUnavailable ? undefined : state)).toMatchObject({ location: 'ssh', project: 'app' });
  } finally { await stream.close(); }
  await runtime.close();
  expect(observers.size).toBe(0);
  locations.settings = () => { throw new Error('Startup settings failure.'); };
  await expect(open(options)).rejects.toThrow('Startup settings failure');
  expect(observers.size).toBe(0);
});

it('cancels a saved approval on restart when its disabled location is no longer configured', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  let configured = true;
  const options: Partial<RuntimeOptions> = { extensions: [extension], profiles: [developer], mockResponse: runScript,
    workspaceApproval: { ...workspaceApproval, locations: {
      settings: () => ({ revision: 1, enabled: configured ? ['docker'] : [], defaultLocation: configured ? 'docker' : null,
        locations: configured ? [{ id: 'docker' }] : [{ id: 'local' }, { id: 'ssh' }] }),
      binding: id => configured && id === 'docker' ? workspaceApproval : undefined,
      save: async () => { throw new Error('Unexpected settings write.'); }
    } } };
  let runtime = await open(options);
  const { id } = await runtime.create({ location: 'docker' });
  await runtime.submit(id, 'pwd', 'before-restart');
  const pending = await approval(runtime, id);
  await runtime.close();
  // The disable was persisted before Pipal could cancel the parked call. The operator also removed its Docker stanza.
  configured = false;
  runtime = await open({ ...options, dataDir: roots[0] });
  expect(await runtime.waitingForApproval()).toEqual([]);
  await expect(runtime.approveWorkspace(id, pending.taskId, true, pending.park)).rejects.toMatchObject({ status: 409 });
  expect(await settled(runtime, id)).toMatchObject({ location: 'docker', workspaceUnavailable: true, status: 'stopped' });
  expect(calls).toEqual([]);
});

it('keeps a stale workspace approval decidable and asks again before it runs under a new workspace', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const options: Partial<RuntimeOptions> = { extensions: [extension], profiles: [developer], workspaceApproval, clock: manualClock(), mockResponse: runScript };
  let runtime = await open(options);
  const ids: string[] = [];
  for (const name of ['denied', 'approved', 'ungranted', 'offline']) {
    const { id } = await runtime.create();
    await runtime.submit(id, 'pwd', name);
    await approval(runtime, id);
    ids.push(id);
  }
  const [denied, approved, ungranted, offline] = ids;
  await runtime.close();
  const moved = { ...options, dataDir: roots[0], workspaceApproval: { ...workspaceApproval, scope: 'b' } };
  runtime = await open(moved);
  const old = await approval(runtime, denied);
  expect(old).toMatchObject({ stale: true, arguments: JSON.stringify({ command: 'pwd' }, null, 2) });
  await runtime.approveWorkspace(denied, old.taskId, false, old.park);
  const tool = async (id: string) => (await settled(runtime, id)).messages.findLast(message => message.role === 'tool');
  expect(await tool(denied)).toMatchObject({ failed: true, text: expect.stringContaining('denied') });
  const stale = await approval(runtime, approved);
  await runtime.approveWorkspace(approved, stale.taskId, true, stale.park);
  const fresh = await approval(runtime, approved, request => !request.stale);
  expect([fresh.taskId, fresh.park]).toEqual([stale.taskId, stale.park + 1]);
  await expect(runtime.approveWorkspace(approved, stale.taskId, true, stale.park)).rejects
    .toMatchObject({ status: 409, message: 'This workspace request changed. Review the current request.' });
  expect(calls).toEqual([]);
  await runtime.approveWorkspace(approved, fresh.taskId, true, fresh.park);
  expect((await settled(runtime, approved)).status).toBe('idle');
  expect(calls).toEqual(['pwd']);
  await runtime.close();
  // A profile that lost the tool fails the call when it is approved.
  runtime = await open({ ...moved, profiles: [{ ...developer, extensions: [] }] });
  const lost = await approval(runtime, ungranted);
  expect(lost.stale).toBe(true);
  await runtime.approveWorkspace(ungranted, lost.taskId, true, lost.park);
  expect(await tool(ungranted)).toMatchObject({ failed: true, text: expect.stringContaining('does not permit') });
  await runtime.close();
  // Without an isolated project, the call can still be decided.
  runtime = await open({ dataDir: roots[0], profiles: [{ ...developer, extensions: [] }], clock: options.clock, mockResponse: runScript });
  const orphan = await approval(runtime, offline);
  expect(orphan.stale).toBe(true);
  await runtime.approveWorkspace(offline, orphan.taskId, false, orphan.park);
  expect(await tool(offline)).toMatchObject({ failed: true });
  expect(calls).toEqual(['pwd']);
}, 15_000);

it('asks again on a key of its own when the workspace changes back to one it already asked under', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const options: Partial<RuntimeOptions> = { extensions: [extension], profiles: [developer], workspaceApproval, clock: manualClock(), mockResponse: runScript };
  let runtime = await open(options);
  const approved = (await runtime.create()).id;
  const denied = (await runtime.create()).id;
  for (const id of [approved, denied]) {
    await runtime.submit(id, 'pwd', id);
    await approval(runtime, id);
  }
  // Workspace a, then b, then a again: each stale approval makes the call ask under the current workspace.
  for (const scope of ['b', 'a']) {
    await runtime.close();
    runtime = await open({ ...options, dataDir: roots[0], workspaceApproval: { ...workspaceApproval, scope } });
    for (const id of [approved, denied]) {
      const stale = await approval(runtime, id);
      expect(stale.stale).toBe(true);
      await runtime.approveWorkspace(id, stale.taskId, true, stale.park);
      expect((await approval(runtime, id, request => !request.stale)).taskId).toBe(stale.taskId);
    }
  }
  expect(calls).toEqual([]);
  await decide(runtime, approved, true);
  expect((await settled(runtime, approved)).status).toBe('idle');
  await decide(runtime, denied, false);
  expect((await settled(runtime, denied)).messages.findLast(message => message.role === 'tool'))
    .toMatchObject({ failed: true, text: expect.stringContaining('denied') });
  expect(calls).toEqual(['pwd']);
}, 15_000);

it('waits for a specialist workspace decision in the specialist chat, passes YOLO to new specialists and clears it on a profile switch', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const chat = { id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: [], delegates: ['developer'] };
  const plain = { id: 'plain', name: 'Plain', model: 'faux/faux-1', instructions: '', extensions: [] };
  const clock = manualClock();
  // The specialist answers only when the test lets it, once its parent waits.
  const answer = Promise.withResolvers<void>();
  const runtime = await open({
    maxConcurrentRuns: 1, clock, runTimeoutMs: 60_000, extensions: [extension], profiles: [chat, developer, plain], workspaceApproval,
    mockResponse: async (ctx, ...rest) => {
      if (getCurrentTools(ctx.messages).some(tool => tool.name === 'bash')) await answer.promise;
      return runScript(ctx, ...rest);
    }
  });
  const parent = (await runtime.create({ profile: 'chat' })).id;
  // The parent chat's own stream shows the specialist's request, and the specialist's other progress does not resend it.
  const stream = follow(runtime, parent);
  await runtime.submit(parent, 'slow', 'ask');
  const child = await stream.until('waiting delegation', state => state.liveTools.find(tool => tool.status === 'sleeping')?.delegation?.conversationId);
  let sent = 0;
  const shown = stream.until('specialist request', state => {
    sent++;
    return state.liveTools.find(tool => tool.delegation?.approvals)?.delegation;
  });
  answer.resolve();
  const request = await approval(runtime, child);
  expect(await shown).toEqual({ conversationId: child, profile: 'developer', approvals: [{ name: 'bash', approval: request }] });
  expect(sent).toBe(1);
  expect((await runtime.get(parent)).liveTools.some(tool => tool.approval)).toBe(false);
  await expect(runtime.approveWorkspace(parent, request.taskId, true, request.park)).rejects.toMatchObject({ status: 409 });
  // The waiting chat holds no run slot, and neither deadline counts the wait.
  const other = (await runtime.create({ profile: 'plain' })).id;
  await runtime.submit(other, 'hello', 'other');
  await settled(runtime, other);
  const statuses = async () => [(await runtime.get(parent)).status, (await runtime.get(child)).status];
  await clock.advance(120_000);
  expect(await statuses()).toEqual(['running', 'running']);
  // The decision gives both runs the time they had left, and then their shared deadline stops both.
  await runtime.approveWorkspace(child, request.taskId, true, request.park);
  await running(runtime, child);
  expect(await stream.until('decided request', state => state.liveTools.find(tool => tool.delegation && !tool.delegation.approvals)))
    .toMatchObject({ status: 'sleeping' });
  await stream.close();
  await clock.advance(59_000);
  expect(await statuses()).toEqual(['running', 'running']);
  await clock.advance(1_000);
  // The time limit ends the specialist's run with the parent's, and both report it.
  for (const chat of [parent, child]) expect(await runtime.get(chat)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  // An approved specialist call completes the delegation.
  await runtime.submit(parent, 'pwd', 'approve');
  const second = await delegated(runtime, parent);
  await decide(runtime, second, true);
  expect((await settled(runtime, parent)).messages.at(-1)?.text).toBe('Done.');
  expect((await runtime.get(second)).status).toBe('idle');
  const [parentInfo, firstChild, secondChild] = await Promise.all([parent, child, second].map(id => runtime.sessionInfo(id)));
  expect(firstChild.tokens.total).toBeGreaterThan(0);
  expect(secondChild.cost).toBe(0.25);
  expect(parentInfo.cost).toBe(0);
  expect(parentInfo.specialists).toEqual({ count: 2, cost: firstChild.cost + secondChild.cost,
    tokens: firstChild.tokens.total + secondChild.tokens.total });
  expect(secondChild.specialists).toBeUndefined();
  expect(calls).toEqual(['slow', 'pwd']);
  await runtime.configure(parent, { yolo: true });
  await runtime.submit(parent, 'ls', 'yolo');
  expect((await settled(runtime, parent)).status).toBe('idle');
  expect(calls).toEqual(['slow', 'pwd', 'ls']);
  expect((await runtime.configure(parent, { profile: 'developer' })).yolo).toBeUndefined();
  expect((await runtime.configure(parent, { profile: 'chat' })).yolo).toBeUndefined();
}, 15_000);

it('shows a waiting specialist request in the parent chat after a restart without the isolated project', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const chat = { id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: [], delegates: ['developer'] };
  const options: Partial<RuntimeOptions> = { clock: manualClock(), extensions: [extension], profiles: [chat, developer], workspaceApproval, mockResponse: runScript };
  let runtime = await open(options);
  const parent = (await runtime.create({ profile: 'chat' })).id;
  await runtime.submit(parent, 'pwd', 'ask');
  const child = await delegated(runtime, parent);
  const request = await approval(runtime, child);
  await runtime.close();
  // Docker was unavailable at this start, so no profile has project access.
  runtime = await open({ ...options, dataDir: roots[0], extensions: [], workspaceApproval: undefined, profiles: [chat, { ...developer, extensions: [] }] });
  expect(runtime.profiles.some(profile => profile.workspace)).toBe(false);
  expect((await runtime.waitingForApproval()).map(row => row.id)).toEqual([parent]);
  expect(await until(runtime, parent, 'specialist request', state => state.liveTools.find(tool => tool.delegation)?.delegation?.approvals))
    .toEqual([{ name: 'bash', approval: { ...request, stale: true } }]);
  await runtime.approveWorkspace(child, request.taskId, false, request.park);
  expect((await settled(runtime, parent)).messages.at(-1)?.text).toBe('Done.');
  expect(await runtime.waitingForApproval()).toEqual([]);
  expect(calls).toEqual([]);
}, 15_000);

it('shows artifacts a specialist published with its delegate result and shares them within the delegation', async () => {
  expect(webArtifactsExtension.tools?.[0].description).toContain('The preview runs in a sandboxed frame that blocks fetches and external subresources, with no storage '
    + '(localStorage, sessionStorage, IndexedDB, cookies), and no navigation or popups. Inline scripts and styles, eval, WebAssembly, '
    + 'forms handled in JavaScript, alert/confirm/prompt, and data: or blob: images, media and workers work.');
  const grant = [webArtifactsExtension.name];
  const chat = { id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: grant, delegates: ['developer'] };
  const developer = { id: 'developer', name: 'Developer', model: 'faux/faux-1', instructions: '', extensions: grant };
  let artifact = '';
  const results = new Map<string, { name: string; failed: boolean; text: string }>();
  const runtime = await open({ extensions: [webArtifactsExtension], profiles: [chat, developer], mockResponse: ctx => {
    const input = ctx.messages.findLastIndex(message => message.role === 'user');
    const text = contentText(ctx.messages[input].content);
    const result = ctx.messages.slice(input + 1).findLast(message => message.role === 'toolResult');
    if (result) results.set(text, { name: result.toolName, failed: result.isError, text: contentText(result.content) });
    const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
    if (text === 'Build a demo.') return result ? fauxAssistantMessage('Published.') : call('publish_web_artifact', { title: 'Child demo', html: '<p>CHILD</p>' });
    if (text === 'Read the demo.' || text === 'peek') return result ? fauxAssistantMessage('Read.') : call('read_web_artifact', { id: artifact });
    if (text !== 'revise') {
      return result ? fauxAssistantMessage('Published.') : call('delegate', { profile: 'developer', task: text === 'make' ? 'Build a demo.' : 'Read the demo.' });
    }
    if (!result) return call('read_web_artifact', { id: artifact });
    return result.toolName === 'read_web_artifact'
      ? call('publish_web_artifact', { title: 'Parent revision', html: '<p>PARENT</p>', revises: artifact }) : fauxAssistantMessage('Revised.');
  } });
  const parent = (await runtime.create({ profile: 'chat' })).id;
  await runtime.submit(parent, 'make', 'make');
  const made = await settled(runtime, parent);
  const delegation = made.messages.find(message => message.name === 'delegate')?.delegation;
  artifact = delegation?.artifacts?.[0]?.id ?? '';
  expect(delegation?.artifacts).toEqual([{ id: artifact, conversationId: delegation?.conversationId, title: 'Child demo' }]);
  expect(results.get('make')?.text).toBe(`Published.\n\nArtifacts the specialist published, shown in this chat: ${artifact} (Child demo).`);
  expect((await runtime.history(parent, Number.MAX_SAFE_INTEGER)).messages).toEqual(made.messages);
  for (const id of [delegation!.conversationId, parent]) expect(await runtime.webArtifact(id, artifact)).toEqual({ title: 'Child demo', html: '<p>CHILD</p>' });
  await runtime.submit(parent, 'revise', 'revise');
  const revised = await settled(runtime, parent);
  expect(revised.messages.find(message => message.artifact)?.artifact).toMatchObject({ conversationId: parent, title: 'Parent revision', revises: artifact });
  // A later specialist of the same chat reads it too. Another chat does not.
  await runtime.submit(parent, 'again', 'again');
  await settled(runtime, parent);
  expect(results.get('Read the demo.')).toEqual({ name: 'read_web_artifact', failed: false, text: '<p>CHILD</p>' });
  const other = (await runtime.create({ profile: 'chat' })).id;
  await runtime.submit(other, 'peek', 'peek');
  await settled(runtime, other);
  expect(results.get('peek')).toMatchObject({ name: 'read_web_artifact', failed: true });
  await expect(runtime.webArtifact(other, artifact)).rejects.toMatchObject({ status: 404 });
});

it('keeps the document of a rejected publish call out of snapshots and history', async () => {
  const marker = 'REJECTED_DOCUMENT_MARKER';
  let seen = '';
  const runtime = await open({
    extensions: [webArtifactsExtension],
    profiles: [{ id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: [webArtifactsExtension.name] }],
    mockResponse: ctx => {
      const result = ctx.messages.at(-1);
      if (result?.role !== 'toolResult') {
        return fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Bad', html: `<p>${marker}</p>`, revises: 'v1' }), { stopReason: 'toolUse' });
      }
      seen = contentText(result.content);
      return fauxAssistantMessage('Done.');
    }
  });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Publish it.', 'bad');
  const state = await settled(runtime, id);
  expect(seen).toContain('revises');
  expect(state.messages.find(message => message.name === 'publish_web_artifact')).toMatchObject({ failed: true, text: expect.stringContaining('revises') });
  expect(JSON.stringify(state)).not.toContain(marker);
  expect(JSON.stringify(await runtime.history(id, Number.MAX_SAFE_INTEGER))).not.toContain(marker);
});

it('runs a workspace read without approval and accepts YOLO only where a profile reaches the project', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const plain = { id: 'plain', name: 'Plain', model: 'faux/faux-1', instructions: '', extensions: [] };
  const runtime = await open({ extensions: [extension], profiles: [developer, plain], workspaceApproval, mockResponse: runScript });
  const { id } = await runtime.create();
  await runtime.submit(id, 'read notes.txt', 'read');
  expect((await settled(runtime, id)).messages.find(message => message.name === 'read')).toMatchObject({ failed: false, text: 'contents' });
  expect(calls).toEqual(['read notes.txt']);
  await expect(runtime.create({ profile: 'plain', yolo: true })).rejects.toMatchObject({ status: 400 });
  const other = (await runtime.create({ profile: 'plain' })).id;
  await expect(runtime.configure(other, { yolo: true })).rejects.toMatchObject({ status: 400 });
  expect((await runtime.configure(id, { yolo: true })).yolo).toBe(true);
}, 15_000);

it('resumes an overdue routine once, keeps its receipt and pauses the next alarm when archived', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:30Z'));
  try {
    let runtime = await open();
    const chat = await runtime.create();
    const definition = { name: 'Minute report', prompt: 'Report', schedule: { kind: 'cron' as const, expression: '* * * * *', timezone: 'UTC' } };
    const routine = await runtime.routines.create(chat.id, definition);
    expect(routine.nextRunAt).toBe(Date.parse('2027-01-01T00:01Z'));
    await runtime.close();
    clock.mockReturnValue(Date.parse('2027-01-05T11:40:15Z'));
    runtime = await open({ dataDir: roots.at(-1)! });
    const expected = {
      id: routine.id, state: 'active', revision: 1, nextRunAt: Date.parse('2027-01-05T11:41Z'),
      lastRun: { scheduledAt: Date.parse('2027-01-05T11:40Z'), status: 'completed' }
    };
    await vi.waitFor(async () => expect(await runtime.routines.list(chat.id)).toMatchObject([expected]));
    expect((await runtime.get(chat.id)).messages.map(m => [m.role, m.routineName])).toEqual([['user', routine.name], ['assistant', undefined]]);
    await runtime.close();
    runtime = await open({ dataDir: roots.at(-1)! });
    expect(await runtime.routines.list(chat.id)).toMatchObject([expected]);
    await runtime.configure(chat.id, { archived: true });
    await runtime.configure(chat.id, { archived: false });
    expect(await runtime.routines.list(chat.id)).toMatchObject([{ state: 'paused', revision: 2, nextRunAt: null, lastRun: expected.lastRun }]);
  } finally { clock.mockRestore(); }
});

it('defers scheduled work at the global run limit and uses the chat’s workspace approval gate on dispatch', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const runtime = await open({ extensions: [extension], profiles: [developer], workspaceApproval, mockResponse: runScript, maxConcurrentRuns: 1 });
  const first = await runtime.create({ yolo: true });
  const target = await runtime.create();
  await runtime.submit(first.id, 'slow', 'occupy-slot');
  await vi.waitFor(() => expect(calls).toContain('slow'));
  const localTime = new Date(Date.now() + 250).toISOString().slice(0, -1);
  await runtime.routines.create(target.id, { name: 'Check files', prompt: 'check', schedule: { kind: 'once', timezone: 'UTC', localTime } });
  await delay(500);
  expect((await runtime.get(target.id)).messages).toEqual([]);
  await runtime.stop(first.id);
  await vi.waitFor(async () => expect((await runtime.get(target.id)).liveTools[0]?.approval).toBeDefined(), { timeout: 9000 });
  expect(calls).toEqual(['slow']);
  expect(await runtime.routines.list(target.id)).toMatchObject([{ lastRun: { status: 'waiting' } }]);
  expect(await runtime.routines.listAll()).toMatchObject([{ conversationId: target.id, routines: [{ lastRun: { status: 'waiting' } }] }]);
  await runtime.stop(target.id);
  await vi.waitFor(async () => expect(await runtime.routines.list(target.id)).toMatchObject([{ lastRun: { status: 'stopped' } }]));
}, 15_000);

it('rearms an edited schedule and discards paused and deleted occurrences across a restart', async () => {
  const start = Date.parse('2027-02-03T00:00Z');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    let runtime = await open();
    const { id } = await runtime.create();
    const schedule = { kind: 'once' as const, localTime: '2027-02-03T01:00', timezone: 'UTC' };
    const original = { name: 'Old name', prompt: 'Old prompt', schedule };
    const [move, pause, remove] = await Promise.all(['Move', 'Pause', 'Remove'].map(name => runtime.routines.create(id, { ...original, name })));
    expect(move.revision).toBe(1);
    const updated = { name: 'Updated', prompt: 'Updated prompt', schedule: { ...schedule, localTime: '2027-02-03T02:00' } };
    expect(await runtime.routines.edit(id, move.id, updated, 1)).toMatchObject({ ...updated, revision: 2 });
    // An editor that loaded an earlier revision is refused, and the routine keeps the change.
    await expect(runtime.routines.edit(id, move.id, original, 1)).rejects
      .toMatchObject({ status: 409, message: 'This routine changed since you opened it. Reload it and try again.' });
    expect(await runtime.routines.setPaused(id, pause.id, true)).toMatchObject({ state: 'paused', revision: 2 });
    expect(await runtime.routines.setPaused(id, pause.id, true)).toMatchObject({ state: 'paused', revision: 2 });
    await runtime.routines.remove(id, remove.id);
    // Stopping a foreground run leaves this chat's background alarm armed.
    await runtime.submit(id, 'a'.repeat(4000), 'manual');
    await runtime.stop(id);
    await runtime.close();
    clock.mockReturnValue(start + 3 * 3600_000);
    runtime = await open({ dataDir: roots.at(-1)! });
    await vi.waitFor(async () => expect((await runtime.routines.list(id)).find(item => item.id === move.id))
      .toMatchObject({ ...updated, state: 'finished', revision: 3, lastRun: { status: 'completed', scheduledAt: start + 2 * 3600_000 } }));
    const delivered = (await runtime.get(id)).messages.filter(message => message.routineName);
    expect(delivered.map(message => [message.routineName, message.text])).toEqual([['Updated', 'Updated prompt']]);
    await expect(runtime.routines.setPaused(id, pause.id, false)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Edit its time/) });
    expect((await runtime.routines.list(id)).find(item => item.id === pause.id)).toMatchObject({ state: 'paused', revision: 2, lastRun: null });
  } finally { clock.mockRestore(); }
});

it('keeps a chat’s other routines when the calendar cannot place an occurrence', async () => {
  // Lord Howe Island turns its clocks back 30 minutes at 15:00 UTC, and the parser cannot place the hour after 14:00.
  const real = Date.now.bind(Date);
  let offset = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + offset);
  try {
    const runtime = await open();
    const chat = await runtime.create();
    offset = Date.parse('2027-04-03T13:59:59Z') - real();
    const hourly = await runtime.routines.create(chat.id, {
      name: 'Hourly', prompt: 'Hourly prompt', schedule: { kind: 'cron', expression: '0 * * * *', timezone: 'Australia/Lord_Howe' }
    });
    await runtime.routines.create(chat.id, { name: 'Once', prompt: 'Once prompt', schedule: { kind: 'once', localTime: '2027-04-03T14:00:01.500', timezone: 'UTC' } });
    await vi.waitFor(async () => expect(await runtime.routines.list(chat.id)).toMatchObject([
      { id: hourly.id, state: 'paused', revision: 2, nextRunAt: null, lastRun: {
        scheduledAt: Date.parse('2027-04-03T14:00Z'), status: 'failed', reason: 'Pipal could not calculate the run times of this schedule.'
      } },
      { state: 'finished', revision: 2, lastRun: { status: 'completed' } }
    ]), { timeout: 8000 });
    expect((await runtime.get(chat.id)).messages.map(m => m.routineName ?? m.text)).toEqual(['Once', 'Local echo: Once prompt']);
  } finally { clock.mockRestore(); }
}, 15_000);

it('runs a routine that comes due during its chat’s run as soon as the run ends', async () => {
  const { extension, developer, calls, workspaceApproval } = workspaceTool();
  const runtime = await open({ extensions: [extension], profiles: [developer], workspaceApproval, mockResponse: runScript });
  const chat = await runtime.create({ yolo: true });
  // Only the scheduler submits under a routine request ID.
  await expect(runtime.submit(chat.id, 'slow', 'routine:claimed')).rejects.toMatchObject({ status: 400 });
  await runtime.submit(chat.id, 'slow', 'occupy-chat');
  await vi.waitFor(() => expect(calls).toContain('slow'));
  const localTime = new Date(Date.now() + 250).toISOString().slice(0, -1);
  await runtime.routines.create(chat.id, { name: 'Follow-up', prompt: 'after', schedule: { kind: 'once', timezone: 'UTC', localTime } });
  await delay(500);
  expect(await runtime.routines.list(chat.id)).toMatchObject([{ state: 'active', lastRun: null }]);
  await runtime.stop(chat.id);
  // The alarm waits for the run's task rather than polling, so the prompt follows at once.
  await vi.waitFor(() => expect(calls).toEqual(['slow', 'after']), { timeout: 2000 });
  await vi.waitFor(async () => expect(await runtime.routines.list(chat.id)).toMatchObject([{ state: 'finished', lastRun: { status: 'completed' } }]));
}, 15_000);

it('lists, archives and restores a chat without routines without writing a routines document', async () => {
  const runtime = await open();
  const { id } = await runtime.create();
  expect(await runtime.routines.list(id)).toEqual([]);
  expect(await runtime.routines.listAll()).toEqual([]);
  await expect(runtime.routines.setPaused(id, crypto.randomUUID(), true)).rejects.toMatchObject({ status: 404 });
  await runtime.configure(id, { archived: true });
  await runtime.configure(id, { archived: false });
  await runtime.close();
  const providers = modelRegistry({ dataDir: roots[0] });
  const harness = await Harness.open(await openNodeSqliteStorage(join(roots[0], 'durable.sqlite')), {
    models: providers.models, registry: createRegistry()
  }, BACKGROUND_CONTEXT);
  try {
    const Routines = defineDoc({
      kind: 'pipal.routines', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true
    });
    expect(await harness.snapshot(Routines, Number(id) as ConversationId, BACKGROUND_CONTEXT)).toBeUndefined();
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await providers.close();
  }
});

it('pins the project to its directory identity and refuses stale tools after a restart', async () => {
  const { extension, calls } = workspaceTool();
  const options = {
    profiles: [{ id: 'developer', name: 'Developer', instructions: 'Develop.', extensions: [extension.name] }],
    extensions: [extension], mockResponse: runScript,
    workspaceApproval: { scope: 'development', extensions: [extension.name], projects: [
      { id: 'first', directory: '/src/first', scope: 'first-v1' }, { id: 'second', directory: '/src/second', scope: 'second-v1' }
    ] }
  };
  let runtime = await open(options);
  expect(runtime.profiles[0].projects).toEqual(['first', 'second']);
  expect((await runtime.create()).project).toBe('first');
  const chat = await runtime.create({ project: 'second', yolo: true });
  await expect(runtime.configure(chat.id, { project: 'first' })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.create({ project: 'third' })).rejects.toMatchObject({ status: 400 });
  await runtime.submit(chat.id, 'before', 'before');
  expect((await settled(runtime, chat.id)).yolo).toBe(true);
  expect(calls).toEqual(['before']);
  await runtime.close();
  options.workspaceApproval.projects[1].scope = 'replacement';
  runtime = await open({ ...options, dataDir: roots[0] });
  expect((await runtime.get(chat.id)).yolo).toBeUndefined();
  await runtime.submit(chat.id, 'after', 'after');
  expect((await settled(runtime, chat.id)).messages.findLast(m => m.role === 'tool')?.text).toContain('no current workspace binding');
  expect(calls).toEqual(['before']);
});

it('opens a user-named project on first use and replays a creation receipt without provisioning it again', async () => {
  const { extension } = workspaceTool();
  const projects = [{ id: 'source', directory: '/src', scope: 'legacy' }];
  const openProject = vi.fn(async (id: string) => { projects.push({ id, directory: '/projects/' + id, scope: id }); });
  const runtime = await open({
    profiles: [
      { id: 'developer', name: 'Developer', instructions: '', extensions: [extension.name] },
      { id: 'reader', name: 'Reader', instructions: '', extensions: [] }
    ],
    extensions: [extension], workspaceApproval: { scope: 'dev', extensions: [extension.name], projects, openProject }
  });
  expect(runtime.profiles[0]).toMatchObject({ canCreateProjects: true, projects: ['source'] });
  expect(runtime.profiles[1].canCreateProjects).toBeUndefined();
  for (const project of ['', '../other', '/home/dev', 'folder/child', 'a'.repeat(65)]) {
    await expect(runtime.create({ project })).rejects.toMatchObject({ status: 400 });
  }
  await expect(runtime.create({ project: 'other', model: 'invalid' })).rejects.toMatchObject({ status: 400 });
  await expect(runtime.create({ project: 'other', profile: 'reader' })).rejects.toMatchObject({ status: 400 });
  expect(openProject).not.toHaveBeenCalled();
  expect((await runtime.create()).project).toBe('pipal-scratch');
  const id = crypto.randomUUID();
  const input = { project: 'Discourse Dev' };
  const chat = await runtime.create(input, id);
  expect(chat.project).toBe(input.project);
  expect((await runtime.create(input)).project).toBe(input.project);
  expect(runtime.profiles[0].projects).toContain(input.project);
  projects.pop(); // Simulate a later configuration in which the project is unavailable.
  expect((await runtime.create(input, id)).id).toBe(chat.id);
  await expect(runtime.create({ project: 'different' }, id)).rejects.toMatchObject({ status: 409 });
  expect(openProject.mock.calls).toEqual([['pipal-scratch'], ['Discourse Dev']]);
  const creating = Promise.withResolvers<void>(), continueCreation = Promise.withResolvers<void>();
  openProject.mockImplementationOnce(async name => {
    creating.resolve();
    await continueCreation.promise;
    projects.push({ id: name, directory: '/projects/' + name, scope: name });
  });
  const simultaneous = crypto.randomUUID();
  const first = runtime.create({ project: 'First' }, simultaneous);
  await creating.promise;
  try {
    await expect(runtime.create({ project: 'Second' }, simultaneous)).rejects.toMatchObject({ status: 409 });
  } finally { continueCreation.resolve(); }
  expect((await first).project).toBe('First');
  expect(openProject).not.toHaveBeenCalledWith('Second');
});

it('recovers pre-location SSH creation receipts only for the same request and destination', async () => {
  const { developer, extension, workspaceApproval } = workspaceTool();
  const projects = [{ id: 'Existing', directory: '/remote/Existing', scope: 'ssh-existing' }];
  const openProject = vi.fn(async (id: string) => {
    if (!projects.some(p => p.id === id)) projects.push({ id, directory: '/remote/' + id, scope: 'ssh-' + id });
  });
  const ssh = { ...workspaceApproval, projects, openProject };
  const options = { profiles: [developer], extensions: [extension], workspaceApproval: ssh };
  let runtime = await open(options);
  const complete = crypto.randomUUID(), pending = crypto.randomUUID();
  const { id } = await runtime.create({ project: 'Existing' }, complete);
  openProject.mockRejectedValueOnce(new Error('Interrupted before opening'));
  await expect(runtime.create({ project: 'New' }, pending)).rejects.toThrow('Interrupted before opening');
  await runtime.close();
  const local = { scope: 'local', projects: [{ id: 'Existing', directory: '/local/Existing', scope: 'local-existing' }] };
  const locations: WorkspaceLocations = {
    settings: () => ({ revision: 1, enabled: ['ssh', 'local'], defaultLocation: 'local', defaultYolo: true,
      locations: [{ id: 'ssh' }, { id: 'local' }] }),
    binding: where => where === 'local' ? local : where === 'ssh' ? ssh : undefined,
    save: async () => { throw new Error('Unexpected settings write.'); }
  };
  runtime = await open({ ...options, dataDir: roots[0], workspaceApproval: { ...workspaceApproval, locations } });
  for (const [key, project] of [[complete, 'Existing'], [pending, 'New']]) {
    await expect(runtime.create({ project, location: 'local' }, key)).rejects.toMatchObject({ status: 409 });
    await expect(runtime.create({ project, location: 'ssh', title: 'Changed' }, key)).rejects.toMatchObject({ status: 409 });
  }
  const finishedBeforeUpgrade = await runtime.create({ project: 'Existing', location: 'ssh' }, complete);
  expect(finishedBeforeUpgrade).toMatchObject({ id, location: 'ssh' });
  expect(finishedBeforeUpgrade.yolo).toBeUndefined();
  const finished = await runtime.create({ project: 'New', location: 'ssh' }, pending);
  expect(finished).toMatchObject({ project: 'New', location: 'ssh' });
  expect(finished.yolo).toBeUndefined();
  expect((await runtime.create({ project: 'New' }, pending)).id).toBe(finished.id);
  expect(await runtime.list()).toHaveLength(2);
  const current = crypto.randomUUID();
  expect(await runtime.create({ project: 'Existing' }, current)).toMatchObject({ location: 'local', yolo: true });
  await expect(runtime.create({ project: 'Existing', location: 'ssh' }, current)).rejects.toMatchObject({ status: 409 });
});

it('keeps a worker and its approvals across short waits and restarts, then continues its transcript', async () => {
  const { extension, calls } = workspaceTool();
  const clock = manualClock();
  let handle = '';
  const options: RuntimeOptions = {
    dataDir: await mkdtemp(join(tmpdir(), 'pipal-worker-')), maxConcurrentRuns: 1, clock, workerTimeoutMs: 60_000,
    profiles: [{ id: 'developer', name: 'Developer', instructions: 'Develop.', extensions: [extension.name] }],
    extensions: [extension], workspaceApproval: { scope: 'development', extensions: [extension.name],
      projects: [{ id: 'source', directory: '/src', scope: 'source-1' }] },
    mockResponse: ctx => {
      const text = contentText(ctx.messages.findLast(m => m.role === 'user')?.content ?? '');
      const last = ctx.messages.at(-1);
      const call = (name: string, args: Record<string, string | number>) =>
        fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
      if (last?.role === 'toolResult') {
        const result = contentText(last.content);
        if (last.toolName === 'start_worker' && text === 'launch' && !last.isError) {
          handle = result.match(/Worker (\d+)/)![1];
          return call('wait_worker', { id: handle, seconds: 1 });
        }
        return fauxAssistantMessage(result);
      }
      if (text === 'launch') return call('start_worker', { profile: 'developer', task: 'compile' });
      if (text === 'collect') return call('wait_worker', { id: handle, seconds: 60 });
      if (text === 'follow up') return call('continue_worker', { id: handle, task: 'health check' });
      if (text === 'expire worker') return call('continue_worker', { id: handle, task: 'slow' });
      if (text === 'inspect') return call('worker_status', { id: handle });
      if (text === 'cancel worker') return call('stop_worker', { id: handle });
      return call('bash', { command: text });
    }
  };
  let runtime = await open(options);
  const parent = await runtime.create();
  await runtime.submit(parent.id, 'launch', 'launch');
  const timedWait = await settled(runtime, parent.id);
  expect(timedWait.messages.at(-1)?.text).toContain('running');
  expect(timedWait.worker?.approvals).toHaveLength(1);
  expect((await runtime.get(handle)).project).toBe('source');
  const stranger = await runtime.create();
  await runtime.submit(stranger.id, 'inspect', 'inspect');
  expect((await settled(runtime, stranger.id)).messages.at(-1)?.text).toContain('from this chat');
  await runtime.close();

  runtime = await open(options);
  await runtime.submit(parent.id, 'collect', 'collect');
  await until(runtime, parent.id, 'waiting parent', s => s.liveTools.find(t => t.name === 'wait_worker' && t.status === 'sleeping'));
  // Both the worker and its waiting parent are parked for human input.
  await runtime.submit(stranger.id, 'inspect', 'while-parent-waits');
  await settled(runtime, stranger.id);
  await decide(runtime, handle, true);
  const done = await settled(runtime, parent.id);
  expect(done.worker?.status).toBe('completed');
  expect(done.messages.at(-1)?.text).toContain('completed');
  expect(calls).toEqual(['compile']);

  await runtime.submit(parent.id, 'follow up', 'continue');
  const next = await settled(runtime, parent.id);
  expect(next.worker?.conversationId).toBe(handle);
  await decide(runtime, handle, true);
  await until(runtime, parent.id, 'worker completion', s => s.worker?.status === 'completed' ? true : undefined);
  expect(calls).toEqual(['compile', 'health check']);
  expect((await runtime.get(handle)).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['compile', 'health check']);

  await runtime.submit(parent.id, 'follow up', 'another-assignment');
  await settled(runtime, parent.id);
  await approval(runtime, handle);
  await runtime.submit(parent.id, 'collect', 'last-wait');
  const run = await until(runtime, parent.id, 'waiting parent', s =>
    s.liveTools.some(t => t.name === 'wait_worker' && t.status === 'sleeping') ? s.runId : undefined);
  await runtime.stop(parent.id, run);
  expect((await settled(runtime, parent.id)).worker?.status).toBe('running');
  await runtime.submit(parent.id, 'cancel worker', 'stop');
  await until(runtime, parent.id, 'worker stopped', s => s.worker?.status === 'stopped' ? true : undefined);
  expect((await runtime.get(handle)).liveTools).toEqual([]);
  expect(calls).toEqual(['compile', 'health check']);

  await settled(runtime, parent.id);
  await runtime.submit(parent.id, 'expire worker', 'expire');
  await settled(runtime, parent.id);
  await decide(runtime, handle, true);
  await running(runtime, handle);
  await clock.advance(60_000);
  await until(runtime, parent.id, 'worker failed', s => s.worker?.status === 'failed' ? s.worker : undefined);
  await runtime.submit(parent.id, 'inspect', 'after-timeout');
  expect((await settled(runtime, parent.id)).messages.at(-1)?.text).toContain('failed.\ntime limit reached');
}, 15_000);
