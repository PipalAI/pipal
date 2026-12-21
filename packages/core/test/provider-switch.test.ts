import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import * as api from '../src/api-models.ts';
import { runtimeFixture } from './runtime-fixture.ts';

const first = 'alpha/shared', second = 'beta/shared';
const { open, roots } = runtimeFixture({ apiModels: [first, second], agent: { instructions: '', model: first } });
const tool = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const done = (text = 'Done') => fauxAssistantMessage(text);
function providers() {
  // Identical model IDs force the checks to distinguish providers.
  const model = { id: 'shared', reasoning: true };
  const a = fauxProvider({ provider: 'alpha', models: [model] });
  const b = fauxProvider({ provider: 'beta', models: [model] });
  vi.spyOn(api, 'apiProviders').mockResolvedValue([a.provider, b.provider]);
  return { a, b };
}
afterEach(() => vi.restoreAllMocks());

it('rejects stale settings without changing the model or title', async () => {
  providers();
  const runtime = await open();
  const { id } = await runtime.create({ title: 'Original' });
  await runtime.configure(id, { model: second, expectedModel: first });
  await expect(runtime.configure(id, { expectedModel: first, model: first, title: 'Stale' })).rejects.toMatchObject({ status: 409 });
  expect(await runtime.get(id)).toMatchObject({ title: 'Original', model: second });
});

it('continues a finished child on the current provider and clears an old thinking level after restart', async () => {
  const { a, b } = providers();
  a.setResponses([tool('delegate', { task: 'research' }), done(), done(), done('Old provider')]);
  let runtime = await open();
  const { id } = await runtime.create({ thinkingLevel: 'high' });
  await runtime.submit(id, 'start', 'one');
  const settled = async () => vi.waitFor(async () => {
    const state = await runtime.get(id);
    expect(state.status).toBe('idle');
    expect(state.delegations?.[0]?.status).toBe('completed');
    return state.delegations![0];
  });
  const child = (await settled()).conversationId;
  expect(a.state.callCount).toBe(3);
  expect(await runtime.get(child)).toMatchObject({ model: first, thinkingLevel: 'high' });
  await runtime.configure(id, { model: second, thinkingLevel: null });
  await runtime.close();
  runtime = await open({ dataDir: roots[0] });
  b.setResponses([tool('continue_delegate', { id: child, task: 'revise' }), done(), done()]);
  await runtime.submit(id, 'follow up', 'two', { expectedModel: second });
  expect((await settled()).conversationId).toBe(child);
  expect([a.state.callCount, b.state.callCount]).toEqual([3, 3]);
  const state = await runtime.get(child);
  expect(state).toMatchObject({ model: second, thinkingLevel: null });
  expect(state.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['research', 'revise']);
});

it('requires an active worker to finish before accepting a provider change', async () => {
  const { a, b } = providers();
  const write = defineExtension({ name: 'test.write', tools: [defineTool({
    name: 'write', description: 'Test approval', parameters: obj({}), replay: 'unsafe', execute: async () => ({})
  })] });
  // The parent and child can reach their next generation in either order.
  const step: FauxResponseFactory = ctx => ctx.messages.some(m => m.role === 'toolResult') ? done() : tool('write', {});
  a.setResponses([tool('delegate', { task: 'edit' }), step, step, done()]);
  const runtime = await open({ extensions: [write], workspaceApproval: { scope: 'test', extensions: [write.name] } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'start', 'one');
  const child = await vi.waitFor(async () => {
    const state = await runtime.get(id);
    expect(state.status).toBe('idle');
    expect(state.delegations?.[0]?.status).toBe('waiting');
    return state.delegations![0];
  });
  expect(a.state.callCount).toBe(3);
  expect((await runtime.configure(id, { model: first })).model).toBe(first);
  await expect(runtime.configure(id, { model: second })).rejects.toMatchObject({ status: 409 });
  const { taskId, park } = child.approvals![0].approval;
  await runtime.approveWorkspace(child.conversationId, taskId, true, park);
  await vi.waitFor(async () => expect((await runtime.get(id)).delegations?.[0].status).toBe('completed'));
  expect([a.state.callCount, b.state.callCount]).toEqual([4, 0]);
  expect((await runtime.configure(id, { model: second })).model).toBe(second);
});

it('does not dispatch a title to the old provider when its auth finishes after a switch', async () => {
  const { a, b } = providers();
  const gate = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const auth = a.provider.auth.apiKey!;
  vi.spyOn(auth, 'resolve').mockResolvedValueOnce({ auth: {} }).mockImplementationOnce(async () => {
    pending.resolve();
    await gate.promise;
    return { auth: {} };
  });
  a.setResponses([done('Answer'), done('Outdated title')]);
  const runtime = await open();
  const { id } = await runtime.create({ autoTitle: true, title: 'Original' });
  await runtime.submit(id, 'start', 'one');
  await pending.promise;
  expect(a.state.callCount).toBe(1);
  try { await runtime.configure(id, { model: second }); }
  finally { gate.resolve(); }
  await nextTurn();
  expect([a.state.callCount, b.state.callCount]).toEqual([1, 0]);
  expect((await runtime.get(id)).title).toBe('Original');

  b.setResponses([done(), done(), done(), done(), done('Fifth turn title')]);
  for (let turn = 2; turn <= 5; turn++) {
    await runtime.submit(id, 'next', String(turn), { expectedModel: second });
    await vi.waitFor(async () => expect((await runtime.get(id)).status).toBe('idle'));
  }
  await vi.waitFor(async () => expect((await runtime.get(id)).title).toBe('Fifth turn title'));
  expect([a.state.callCount, b.state.callCount]).toEqual([1, 5]);
});
