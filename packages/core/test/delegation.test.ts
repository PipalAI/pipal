import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, str } from '@earendil-works/pi-schema';
import { createRuntime, type PipalRuntime, type RuntimeOptions } from '../src/index.ts';
import { withoutRequestTime } from '../src/request-time.ts';
import { webArtifactsExtension } from '../src/web-artifacts.ts';

const roots: string[] = [];
const runtimes: PipalRuntime[] = [];
async function open(options: Partial<RuntimeOptions> = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'pipal-delegation-'));
  if (!roots.includes(dataDir)) roots.push(dataDir);
  const runtime = await createRuntime({ dataDir, maxConcurrentRuns: 2, ...options });
  runtimes.push(runtime);
  return runtime;
}
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const tool = (name: string, args: Record<string, string | number>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const done = (text = 'Done.') => fauxAssistantMessage(text);
const text = (ctx: Parameters<NonNullable<RuntimeOptions['mockResponse']>>[0]) => {
  const user = ctx.messages.findLast(m => m.role === 'user');
  return user ? contentText(withoutRequestTime(user)) : '';
};
async function finished(runtime: PipalRuntime, id: string) {
  await vi.waitFor(async () => expect((await runtime.get(id)).status).not.toBe('running'));
  return runtime.get(id);
}
function blocker() {
  const active = new Set<string>();
  const completed = new Set<string>();
  const releases = new Map<string, () => void>();
  const extension = defineExtension({ name: 'test.blocker', tools: [defineTool({
    name: 'hold', description: 'Hold this task until released.', parameters: obj({ key: str() }), replay: 'unsafe',
    async execute({ key }, _api, ctx) {
      active.add(key);
      await new Promise<void>(resolve => {
        releases.set(key, resolve);
        ctx.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
      });
      if (!ctx.abortSignal?.aborted) completed.add(key);
      return { output: [{ type: 'text' as const, text: key + ' finished' }] };
    }
  })] });
  return { extension, active, completed, release: (key: string) => releases.get(key)?.() };
}

it('starts two workspace-free tasks concurrently, keeps the parent responsive, and cancels only an owned task', async () => {
  const hold = blocker();
  const childTools: string[][] = [];
  const runtime = await open({ extensions: [hold.extension], mockResponse: ctx => {
    const input = text(ctx);
    const results = ctx.messages.filter(m => m.role === 'toolResult');
    if (input === 'parallel') {
      if (results.length < 2) return tool('delegate', { task: results.length ? 'B' : 'A' });
      return done('Parent continued while both children worked.');
    }
    if (input === 'overflow') return results.at(-1)?.toolName === 'delegate' ? done(contentText(results.at(-1)!.content)) : tool('delegate', { task: 'C' });
    childTools.push(getCurrentTools(ctx.messages).map(t => t.name));
    return results.length ? done(input + ' answer') : tool('hold', { key: input });
  } });
  const parent = await runtime.create({ thinkingLevel: 'off' });
  await runtime.submit(parent.id, 'parallel', 'parallel');
  await vi.waitFor(() => expect([...hold.active].sort()).toEqual(['A', 'B']));
  const state = await finished(runtime, parent.id);
  expect(state.messages.at(-1)?.text).toContain('Parent continued');
  expect(state.delegations).toHaveLength(2);
  expect(state.delegations?.every(task => task.status === 'running')).toBe(true);
  const [a, b] = state.delegations!;
  expect((await runtime.get(a.conversationId)).thinkingLevel).toBe('off');
  expect(childTools.every(names => !names.includes('delegate') && !names.includes('continue_delegate'))).toBe(true);
  expect(childTools.every(names => !names.some(name => /^(?:create_routine|list_routines|update_routine|pause_routine|delete_routine)$/.test(name)))).toBe(true);
  expect(await runtime.list()).toHaveLength(1);
  const stranger = await runtime.create();
  await expect(runtime.cancelDelegation(stranger.id, a.conversationId)).rejects.toMatchObject({ status: 404 });
  await runtime.cancelDelegation(parent.id, a.conversationId);
  await vi.waitFor(async () => expect((await runtime.get(parent.id)).delegations?.[0].status).toBe('stopped'));
  expect(hold.completed.has('A')).toBe(false);
  expect((await runtime.get(parent.id)).delegations?.[1].status).toBe('running');
  hold.release('B');
  await vi.waitFor(async () => expect((await runtime.get(parent.id)).delegations?.[1].status).toBe('completed'));
  expect(hold.completed.has('B')).toBe(true);
  expect((await runtime.sessionInfo(parent.id)).specialists?.count).toBe(2);
});

it('bounds active children, releases parent run slots while waiting, and returns child results', async () => {
  const hold = blocker();
  let child = '';
  const runtime = await open({ maxConcurrentRuns: 1, extensions: [hold.extension], mockResponse: ctx => {
    const input = text(ctx), last = ctx.messages.at(-1);
    if (input === 'start') {
      if (last?.role === 'toolResult') {
        if (last.toolName === 'delegate' && !child) {
          child = contentText(last.content).match(/Task (\d+)/)![1];
          return tool('delegate', { task: 'second' });
        }
        if (last.toolName === 'delegate') { expect(last.isError).toBe(true); return tool('wait_delegate', { id: child }); }
        return done(contentText(last.content));
      }
      return tool('delegate', { task: 'first' });
    }
    if (input === 'first') return last?.role === 'toolResult' ? done('Child result') : tool('hold', { key: input });
    return done('Other chat can run.');
  } });
  const parent = await runtime.create();
  await runtime.submit(parent.id, 'start', 'start');
  await vi.waitFor(async () => expect((await runtime.get(parent.id)).liveTools.some(t => t.name === 'wait_delegate' && t.status === 'sleeping')).toBe(true));
  expect((await runtime.get(parent.id)).delegations).toHaveLength(1);
  const other = await runtime.create();
  await runtime.submit(other.id, 'hello', 'hello');
  expect((await finished(runtime, other.id)).messages.at(-1)?.text).toBe('Other chat can run.');
  hold.release('first');
  expect((await finished(runtime, parent.id)).messages.at(-1)?.text).toContain('Child result');
});

it('collects child artifacts and keeps their access within the owning conversation tree', async () => {
  let id = '';
  const runtime = await open({ extensions: [webArtifactsExtension], mockResponse: ctx => {
    const input = text(ctx), last = ctx.messages.at(-1);
    if (input === 'parent') {
      if (last?.role !== 'toolResult') return tool('delegate', { task: 'publish' });
      if (last.toolName === 'delegate') { id = contentText(last.content).match(/Task (\d+)/)![1]; return tool('wait_delegate', { id }); }
      return done(contentText(last.content));
    }
    return last?.role === 'toolResult' ? done('Created the artifact.') : tool('publish_web_artifact', { title: 'Child artifact', html: '<p>Child</p>' });
  } });
  const parent = await runtime.create();
  await runtime.submit(parent.id, 'parent', 'parent');
  const result = await finished(runtime, parent.id);
  const artifact = result.delegations?.[0].artifacts?.[0];
  expect(artifact).toMatchObject({ title: 'Child artifact', conversationId: id });
  expect(result.messages.find(m => m.name === 'wait_delegate')?.delegation?.artifacts).toEqual([artifact]);
  expect(result.messages.at(-1)?.text).toContain('Created the artifact.');
  expect(await runtime.webArtifact(parent.id, artifact!.id)).toEqual({ title: 'Child artifact', html: '<p>Child</p>' });
  const other = await runtime.create();
  await expect(runtime.webArtifact(other.id, artifact!.id)).rejects.toMatchObject({ status: 404 });
});

it('reports a scheduled parent waiting on a child approval, without granting the child extra authority', async () => {
  let calls = 0;
  const extension = defineExtension({ name: 'test.workspace', tools: [defineTool({
    name: 'write', description: 'Write a workspace file.', parameters: obj({}), replay: 'unsafe',
    execute: async () => { calls++; return {}; }
  })] });
  const runtime = await open({ extensions: [extension], workspaceApproval: { scope: 'same', extensions: [extension.name] }, mockResponse: ctx => {
    const last = ctx.messages.at(-1);
    if (text(ctx) === 'scheduled') {
      if (last?.role !== 'toolResult') return tool('delegate', { task: 'write' });
      if (last.toolName === 'delegate') return tool('wait_delegate', { id: contentText(last.content).match(/Task (\d+)/)![1] });
      return done();
    }
    return last?.role === 'toolResult' ? done() : tool('write', {});
  } });
  const parent = await runtime.create();
  const at = new Date(Date.now() + 1000);
  await runtime.routines.create(parent.id, { name: 'Test', prompt: 'scheduled', schedule: { kind: 'once', localTime: at.toISOString().slice(0, 19), timezone: 'UTC' } });
  await vi.waitFor(async () => expect((await runtime.routines.list(parent.id))[0].lastRun?.status).toBe('waiting'), { timeout: 5000 });
  const child = (await runtime.get(parent.id)).delegations![0];
  expect(child.status).toBe('waiting');
  expect(calls).toBe(0);
  const approval = child.approvals![0].approval;
  await runtime.approveWorkspace(child.conversationId, approval.taskId, false, approval.park);
  await vi.waitFor(async () => expect((await runtime.routines.list(parent.id))[0].lastRun?.status).toBe('completed'));
  expect(calls).toBe(0);
});

it('omits delegation when disabled and rejects a forced unavailable call', async () => {
  const runtime = await open({ delegationEnabled: false, mockResponse: ctx => {
    expect(getCurrentTools(ctx.messages).map(t => t.name)).not.toContain('delegate');
    return ctx.messages.at(-1)?.role === 'toolResult' ? done() : tool('delegate', { task: 'unavailable' });
  } });
  const chat = await runtime.create();
  await runtime.submit(chat.id, 'Try to delegate.', 'one');
  const result = await finished(runtime, chat.id);
  expect(result.messages.find(m => m.name === 'delegate')?.failed).toBe(true);
  expect(result.delegations).toBeUndefined();
});

it('refreshes child instructions and enabled tools on a follow-up after restart while preserving its conversation', async () => {
  const capability = (name: string) => defineExtension({ name: 'test.' + name, tools: [defineTool({
    name, description: name, parameters: obj({}), execute: async () => ({})
  })] });
  let child = '';
  const offered: string[][] = [];
  const childPrompts: string[] = [];
  const mockResponse: NonNullable<RuntimeOptions['mockResponse']> = ctx => {
    const input = text(ctx), last = ctx.messages.at(-1);
    if (input === 'start' || input === 'follow') {
      if (last?.role !== 'toolResult') return input === 'start' ? tool('delegate', { task: 'first child turn' })
        : tool('continue_delegate', { id: child, task: 'second child turn' });
      if (last.toolName === 'delegate' || last.toolName === 'continue_delegate') {
        child = contentText(last.content).match(/Task (\d+)/)![1];
        return tool('wait_delegate', { id: child });
      }
      return done();
    }
    offered.push(getCurrentTools(ctx.messages).map(t => t.name));
    childPrompts.push(getCurrentSystemPrompt(ctx.messages));
    return done(input);
  };
  let runtime = await open({ agent: { instructions: 'First instructions.' }, extensions: [capability('old_tool')], mockResponse });
  const parent = await runtime.create({ thinkingLevel: 'off' });
  await runtime.submit(parent.id, 'start', 'start', undefined, [], 'Asia/Kolkata');
  await finished(runtime, parent.id);
  const original = child;
  await runtime.close();
  runtime = await open({ dataDir: roots[0], agent: { instructions: 'New instructions.' }, extensions: [capability('new_tool')], mockResponse });
  await runtime.submit(parent.id, 'follow', 'follow', undefined, [], 'Europe/London');
  await finished(runtime, parent.id);
  expect(child).toBe(original);
  expect(offered).toEqual([['old_tool'], ['new_tool']]);
  expect(childPrompts[0]).toContain('browser timezone is Asia/Kolkata');
  expect(childPrompts[1]).toContain('browser timezone is Europe/London');
  expect(childPrompts[1]).not.toContain('browser timezone is Asia/Kolkata');
  const state = await runtime.get(child);
  expect(state.thinkingLevel).toBe('off');
  expect(state.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['first child turn', 'second child turn']);
});
