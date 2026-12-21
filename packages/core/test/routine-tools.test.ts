import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  createRegistry, defineTask, Harness, type ConversationId, type ToolExecutionApi, type ToolRegistration
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type { Routine, RoutineInput } from '../src/contracts.ts';
import { createRoutines, hasRoutines, routineReader } from '../src/routines.ts';
import { Chat } from '../src/chat.ts';

// Keep real task addresses alive so their receipts survive reopening the SQLite store.
const Invocation = defineTask<null, { phase: 'wait' }, null>({
  name: 'test.routine-invocation', version: 1, initial: () => ({ phase: 'wait' }),
  phases: { wait: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'sleeping', checkpoint: { phase: 'wait' } }), ctx) },
  abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

async function open() {
  const directory = await mkdtemp(join(tmpdir(), 'pipal-routine-tools-'));
  let harness!: Harness;
  const routines = createRoutines({
    conversation: id => harness.conversation(id, context),
    writable: async id => (await harness.conversation(Number(id) as ConversationId, context))!,
    exclusive: fn => fn(), prepare: async () => null, armDeadline: async () => {}
  });
  const registry = createRegistry();
  registry.install({ name: 'test.routine-invocations', tasks: [Invocation] });
  registry.install(routines.extension);
  const reopen = async () => {
    if (harness) await harness.close(context);
    harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'durable.sqlite')), {
      models: createModels(), registry
    }, context);
  };
  cleanups.push(async () => {
    await harness?.close(context);
    await rm(directory, { recursive: true, force: true });
  });
  await reopen();
  const chat = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
  await harness.commit(tx => tx.doc(Chat, chat.id), context);
  const invocation = async (conversationId = chat.id) => {
    const taskId = await harness.commit(tx => tx.createTask(Invocation, null, {
      conversationId, ownership: { kind: 'conversation' }, background: true
    }), context);
    // Only the invocation identity and real storage methods are substituted; transactions,
    // ownership records, alarm tasks, receipts, and persistence are all Pi's implementation.
    return {
      taskId, conversationId,
      commit: (change, ctx, options) => harness.commit(change, ctx, options),
      get snapshot() { return harness.snapshot.bind(harness); }
    } as ToolExecutionApi;
  };
  const call = async (name: string, args: unknown, api: ToolExecutionApi) => {
    const tool = (routines.extension.tools as readonly ToolRegistration[]).find(tool => tool.name === name)!;
    const result = await tool.execute(args, api, context);
    if ('kind' in result) throw new Error('Routine tools must finish without parking.');
    return JSON.parse(contentText(result.output ?? []));
  };
  return {
    chat, routines, reopen, invocation, call,
    list: () => routineReader(harness).list(chat.id),
    hasRoutines: () => hasRoutines(harness, chat.id),
    child: async () => {
      const owner = await invocation();
      const child = await harness.createConversation({ ownership: { kind: 'task', taskId: owner.taskId } }, context);
      await harness.commit(tx => tx.doc(Chat, child.id), context);
      return child;
    }
  };
}

const definition: RoutineInput = {
  name: 'Morning news', prompt: 'Create a note with the top 15 Hacker News stories from the last 24 hours.',
  schedule: { kind: 'cron', expression: '0 7 * * *', timezone: 'Asia/Kolkata' }
};

it('reports the scheduled local time and offset across the spring clock change', async () => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-03-13T17:00Z'));
  const test = await open();
  const schedule = { kind: 'cron', expression: '0 18 * * *', timezone: 'America/New_York' };
  const created = await test.call('create_routine', { ...definition, schedule }, await test.invocation());
  expect(created).toMatchObject({
    nextRunAt: Date.parse('2027-03-13T23:00Z'), nextRunLocal: '2027-03-13T18:00:00-05:00[America/New_York]'
  });

  // The next 02:30 falls in the gap. The scheduler runs it at 03:30 under the new offset.
  const { id, revision } = created;
  const updated = await test.call('update_routine', {
    ...definition, id, revision, schedule: { ...schedule, expression: '30 2 * * *' }
  }, await test.invocation());
  expect(updated).toMatchObject({
    nextRunAt: Date.parse('2027-03-14T07:30Z'), nextRunLocal: '2027-03-14T03:30:00-04:00[America/New_York]'
  });
  expect(await test.call('list_routines', {}, await test.invocation())).toEqual({ routines: [updated] });
  expect(await test.call('pause_routine', { id, paused: true, revision: updated.revision }, await test.invocation()))
    .toMatchObject({ nextRunAt: null, nextRunLocal: null });
  clock.mockReturnValue(Date.parse('2027-03-14T08:00Z'));
  expect(await test.call('pause_routine', { id, paused: false, revision: updated.revision + 1 }, await test.invocation()))
    .toMatchObject({ nextRunAt: Date.parse('2027-03-15T06:30Z'), nextRunLocal: '2027-03-15T02:30:00-04:00[America/New_York]' });
});

it('replays creation after reopening without duplicating or resurrecting a deleted routine', async () => {
  const test = await open();
  const api = await test.invocation();
  const created: Routine & { nextRunLocal: string } = await test.call('create_routine', definition, api);
  expect(created).toMatchObject({ ...definition, state: 'active', revision: 1 });
  await test.reopen();
  expect(await test.call('create_routine', definition, api)).toEqual(created);
  const { nextRunLocal, ...routine } = created;
  expect(nextRunLocal).toContain('+05:30[Asia/Kolkata]');
  expect(await test.list()).toEqual([routine]);
  await test.routines.remove(String(test.chat.id), created.id);
  await test.reopen();
  expect(await test.call('create_routine', definition, api)).toEqual(created);
  expect(await test.list()).toEqual([]);
});

it('reuses the active routine when the model retries with a fresh task after reopening', async () => {
  const test = await open();
  const created = await test.call('create_routine', definition, await test.invocation());
  await test.reopen();
  const api = await test.invocation();
  const retry = () => test.call('create_routine', { ...definition, name: definition.name + ' ' }, api);
  expect(await retry()).toEqual(created);
  expect(await test.call('create_routine', definition, await test.invocation())).toEqual(created);
  expect(await test.call('list_routines', {}, await test.invocation())).toEqual({ routines: [created] });
  await test.routines.remove(String(test.chat.id), created.id);
  expect(await retry()).toEqual(created);
  expect(await test.list()).toEqual([]);
});

it('matches equivalent one-off times on retry without rounding or bypassing validation', async () => {
  const test = await open();
  const create = async (suffix: string) => test.call('create_routine', {
    ...definition, schedule: { kind: 'once', localTime: '2099-06-18T15:10' + suffix, timezone: 'America/Denver' }
  }, await test.invocation());
  const first = await create('');
  expect(await create(':00')).toEqual(first);
  expect(await create(':00.000')).toEqual(first);
  const later = await create(':00.1');
  expect(later.nextRunAt).toBe(first.nextRunAt + 100);
  expect(await create(':00.100')).toEqual(later);
  await expect(create(':00.0000')).rejects.toThrow(/unambiguous/);
  expect(await test.list()).toHaveLength(2);
});

it('keeps manual duplicates and distinguishes paused or changed routines', async () => {
  const test = await open();
  const chat = String(test.chat.id);
  const create = async (input = definition) => test.call('create_routine', input, await test.invocation());
  const first = await create();
  expect(await test.routines.create(chat, definition, first.id)).toMatchObject({ id: first.id });
  await expect(test.routines.create(chat, { ...definition, prompt: 'Changed' }, first.id)).rejects.toMatchObject({ status: 409 });
  const second = await test.routines.create(chat, definition, crypto.randomUUID());
  expect(second.id).not.toBe(first.id);
  await test.routines.setPaused(chat, first.id, true);
  expect((await create()).id).toBe(second.id);
  await test.routines.setPaused(chat, second.id, true);
  await create();
  await create({ ...definition, schedule: { ...definition.schedule, timezone: 'UTC' } });
  await create({ ...definition, prompt: definition.prompt + ' ' });
  expect((await test.list()).map(item => item.state)).toEqual(['paused', 'paused', 'active', 'active', 'active']);
});

it('matches the full execution workspace pin, including its revision', async () => {
  const test = await open();
  const pin = { location: 'local' as const, project: 'Reports', projectScope: 'original', workspaceRevision: 1 };
  const create = async () => test.call('create_routine', definition, await test.invocation());
  await test.chat.commit(async tx => { Object.assign(await tx.doc(Chat, test.chat.id), pin); }, context);
  const original = await create();
  await test.chat.commit(async tx => { (await tx.doc(Chat, test.chat.id)).workspaceRevision = 3; }, context);
  const revisited = await create();
  expect(revisited.id).not.toBe(original.id);
  await test.chat.commit(async tx => { (await tx.doc(Chat, test.chat.id)).projectScope = 'replacement'; }, context);
  expect((await create()).id).not.toBe(revisited.id);
  await test.chat.commit(async tx => { (await tx.doc(Chat, test.chat.id)).routineWorkspace = pin; }, context);
  expect(await create()).toEqual(original);
  expect(await test.list()).toHaveLength(3);
});

it('rejects stale updates and replays a successful edit without overwriting a later edit', async () => {
  const test = await open();
  const created = await test.routines.create(String(test.chat.id), definition);
  const api = await test.invocation();
  const args = { ...definition, name: 'Updated in chat', id: created.id, revision: created.revision };
  const updated = await test.call('update_routine', args, api);
  expect(updated).toMatchObject({ name: args.name, revision: 2 });
  const newer = await test.routines.edit(String(test.chat.id), created.id, { ...definition, name: 'Updated in the interface' }, 2);
  await test.reopen();
  expect(await test.call('update_routine', args, api)).toEqual(updated);
  expect(await test.list()).toEqual([newer]);
  await expect(test.call('update_routine', args, await test.invocation())).rejects.toMatchObject({
    status: 409, code: 'routine_revision_conflict'
  });
});

it('replays pause and delete without applying those changes a second time', async () => {
  const test = await open();
  const created = await test.routines.create(String(test.chat.id), definition);
  const pauseApi = await test.invocation();
  const args = { id: created.id, revision: created.revision, paused: true };
  const paused = await test.call('pause_routine', args, pauseApi);
  expect(paused).toMatchObject({ state: 'paused', revision: 2 });
  const resumed = await test.routines.setPaused(String(test.chat.id), created.id, false);
  await test.reopen();
  expect(await test.call('pause_routine', args, pauseApi)).toEqual(paused);
  expect(await test.list()).toEqual([resumed]);
  const deleteApi = await test.invocation();
  const deleted = await test.call('delete_routine', { id: created.id, revision: resumed.revision }, deleteApi);
  expect(deleted).toMatchObject({ ok: true });
  await test.reopen();
  expect(await test.call('delete_routine', { id: created.id, revision: resumed.revision }, deleteApi)).toEqual(deleted);
  expect(await test.list()).toEqual([]);
});

it('lists an empty chat without creating a routines document', async () => {
  const test = await open();
  expect(await test.call('list_routines', {}, await test.invocation())).toEqual({ routines: [] });
  expect(await test.hasRoutines()).toBe(false);
});

it('reads a complete prompt that fits in one tool response without a continuation', async () => {
  const test = await open();
  const prompt = 'a'.repeat(32_768);
  const { id, revision } = await test.routines.create(String(test.chat.id), { ...definition, prompt });
  const page = await test.call('list_routines', { readPrompt: { id, revision } }, await test.invocation());
  expect(page.next).toBeUndefined();
  expect(page.text).toBe(prompt);
});

it('keeps routine results below Pi’s output limit and pages long prompts without splitting characters', async () => {
  const test = await open();
  const chat = String(test.chat.id);
  const prompt = 'a'.repeat(255) + '🌿'.repeat(5000) + '\u0001'.repeat(22000);
  const created = await test.call('create_routine', { ...definition, prompt }, await test.invocation());
  expect(created.promptPreview).toBe('a'.repeat(255));
  expect(created).not.toHaveProperty('prompt');
  const readPrompt = { id: created.id, revision: created.revision };
  for (let i = 1; i <= 8; i++) await test.routines.create(chat, { ...definition, name: String(i), prompt });
  const list = async (args: unknown) => {
    const result = await test.call('list_routines', args, await test.invocation());
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(50 * 1024);
    return result;
  };
  const page = await list({});
  expect(page.routines).toHaveLength(8);
  // An earlier item may disappear between pages.
  await test.routines.remove(chat, page.routines[1].id);
  expect(await list(page.next)).toEqual({ routines: [expect.objectContaining({ name: '8' })] });
  let text = '';
  let next = { readPrompt };
  while (next) {
    const part = await list(next);
    expect(part.text.isWellFormed()).toBe(true);
    text += part.text;
    next = part.next;
  }
  expect(text).toBe(prompt);
  await test.call('update_routine', { ...readPrompt, name: 'Renamed' }, await test.invocation());
  expect((await test.list())[0].prompt).toBe(prompt);
  await expect(list({ readPrompt })).rejects.toMatchObject({ code: 'routine_revision_conflict' });
});

it('rejects every routine tool when directly invoked by a delegated child', async () => {
  const test = await open();
  const created = await test.routines.create(String(test.chat.id), definition);
  const child = await test.child();
  for (const [name, args] of [
    ['create_routine', definition], ['list_routines', {}],
    ['update_routine', { ...definition, id: created.id, revision: 1 }],
    ['pause_routine', { id: created.id, revision: created.revision, paused: true }], ['delete_routine', { id: created.id, revision: created.revision }]
  ] as const) {
    await expect(test.call(name, args, await test.invocation(child.id))).rejects.toThrow(/parent|delegat|top.level/i);
  }
  expect(await test.list()).toEqual([created]);
});
