import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthInteraction, LoginOptions, OAuthCredential } from '@earendil-works/pi-ai';
import { createRuntime, NoEligibleModels, type PipalRuntime } from '../src/index.ts';
import { ChatGPTStore } from '../src/credentials.ts';
import { modelRegistry } from '../src/models.ts';

vi.mock('../src/chatgpt-session.ts', async (original) => ({
  ...await original<typeof import('../src/chatgpt-session.ts')>(),
  verifyChatGPT: async () => ({ subject: 'test-subject', clientId: 'mock-client' })
}));

const fixture = vi.hoisted(() => ({ devices: [] as string[], refreshes: 0, rotating: vi.fn<() => Promise<void>>(), account: 'test-only', validForMs: 60_000 }));
vi.mock('@earendil-works/pi-ai/providers/openai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-ai/providers/openai')>();
  return { openaiProvider() {
    const base = actual.openaiProvider();
    return { ...base, auth: { ...base.auth, oauth: { ...base.auth.oauth!,
      async login(_interaction: AuthInteraction, options: LoginOptions): Promise<OAuthCredential> {
        expect(options.agentName).toBe('Pipal');
        fixture.devices.push(options.getDeviceId!());
        return { type: 'oauth', access: fixture.account + '-access', refresh: fixture.account + '-refresh', expires: Date.now() + fixture.validForMs };
      },
      async refresh(credential: OAuthCredential): Promise<OAuthCredential> {
        expect(credential.refresh).toBe('test-only-refresh');
        fixture.refreshes++;
        await fixture.rotating();
        return { type: 'oauth', clientId: 'pipal-client', access: 'rotated-access', refresh: 'rotated-refresh', expires: Date.now() + 3_600_000 };
      }
    } } };
  } };
});

const interaction: AuthInteraction = { notify() {}, async prompt() { throw new Error('Unexpected prompt'); } };
let dir: string;
let runtime: PipalRuntime | undefined;
let transport: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pipal-chatgpt-'));
  fixture.devices.length = 0;
  fixture.refreshes = 0;
  fixture.account = 'test-only';
  fixture.validForMs = 60_000;
  transport = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://api.openai.com/v1/models');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-only-access');
    return Response.json({ models: [
      { visibility: 'hide', slug: 'gpt-6.2-astra', display_name: 'Hidden' },
      { visibility: 'list', slug: 'unregistered', display_name: 'Unsupported' },
      { visibility: 'list', slug: 'gpt-6.2-sol', display_name: 'Account model',
        supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }, { effort: 'unknown' }] },
      { visibility: 'list', slug: 'gpt-5.5', display_name: 'Second model',
        supported_reasoning_levels: [{ effort: 'high' }, { effort: 'minimal' }] },
      { visibility: 'list', slug: 'gpt-5.4', display_name: 'Third model', supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }] },
      { visibility: 'list', slug: 'gpt-6.2-sol', display_name: 'Duplicate' }
    ] });
  });
  vi.stubGlobal('fetch', transport);
});
afterEach(async () => {
  await runtime?.close(); runtime = undefined;
  vi.unstubAllEnvs(); vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

it('keeps distinct registrations across restarts and never replaces an account based on its email', async () => {
  const signal = new AbortController().signal;
  const store = new ChatGPTStore(dir);
  const one = { clientId: 'registration-1', subject: 'user-1', email: 'same@example.org' };
  const two = { clientId: 'registration-2', subject: 'user-2', email: one.email };
  await store.remember(one, signal);
  await store.remember(two, signal);
  const next = new ChatGPTStore(dir);
  expect(next.registrations).toEqual([{ ...two, id: 2 }, { ...one, id: 1 }]);
  await expect(next.remember({ ...one, subject: two.subject }, signal)).rejects.toThrow();
  await next.remember(one, signal);
  expect(next.registrations).toEqual([{ ...one, id: 1 }, { ...two, id: 2 }]);
  expect(await next.forget(2)).toBe(true);
  expect(await next.forget(2)).toBe(false);
  await next.remember(two, signal);
  expect(new ChatGPTStore(dir).registrations).toEqual([{ ...two, id: 3 }, { ...one, id: 1 }]);
});

it('stages a verified account model and restores its private credentials without network access', async () => {
  runtime = await createRuntime({ dataDir: dir });
  expect(runtime.chatgpt.status()).toEqual({ enabled: true, connected: false, model: '' });
  expect(runtime.models).toHaveLength(1);
  await runtime.chatgpt.login(interaction);
  expect(runtime.chatgpt.status().model).toBe('openai/gpt-6.2-sol');
  const expectedCatalog = [
    { id: 'faux/faux-1', thinkingLevels: ['off'] },
    { id: 'openai/gpt-6.2-sol', name: 'Account model', thinkingLevels: ['medium', 'high'] },
    { id: 'openai/gpt-5.5', name: 'Second model', thinkingLevels: ['high'] },
    { id: 'openai/gpt-5.4', name: 'Third model', thinkingLevels: ['off', 'low'] }
  ];
  expect(runtime.models).toMatchObject(expectedCatalog);
  expect(runtime.agent.model).toBe(runtime.chatgpt.status().model);
  const { id, model } = await runtime.create();
  expect(model).toBe(runtime.chatgpt.status().model);
  const file = join(dir, 'chatgpt-auth.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(fixture.devices[0]).toMatch(/^[a-f0-9-]{36}$/);
  await runtime.close();
  runtime = await createRuntime({ dataDir: dir });
  expect(runtime.models).toMatchObject(expectedCatalog);
  expect(runtime.chatgpt.status().connected).toBe(true);
  expect((await runtime.get(id)).model).toBe('openai/gpt-6.2-sol');
  expect(transport).toHaveBeenCalledOnce();
  const response = Promise.withResolvers<Response>();
  transport.mockReturnValueOnce(response.promise);
  await runtime.submit(id, 'Hold the run', 'active');
  try {
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
    await runtime.chatgpt.logout();
    await expect(runtime.submit(id, 'Still busy', 'busy')).rejects.toMatchObject({ status: 409 });
  } finally { response.resolve(new Response(null, { status: 400 })); }
  await runtime.stop(id);
  expect(runtime.models).toHaveLength(1);
  expect(await readFile(file, 'utf8')).not.toContain('test-only');
  await expect(runtime.submit(id, 'No longer linked', 'gone')).rejects.toMatchObject({ status: 400 });
  await runtime.chatgpt.login(interaction);
  expect(fixture.devices[1]).toBe(fixture.devices[0]);
});

it('serializes the Pi refresh operation and atomically retains its new token pair and model', async () => {
  const first = modelRegistry({ dataDir: dir });
  await first.chatgpt.login(interaction);
  const [one, two] = await Promise.all([first.models.getAuth('openai'), first.models.getAuth('openai')]);
  expect(one?.auth.apiKey).toBe('rotated-access');
  expect(two?.auth.apiKey).toBe('rotated-access');
  expect(fixture.refreshes).toBe(1);
  await first.close();
  const next = modelRegistry({ dataDir: dir });
  expect(next.chatgpt.status().model).toBe('openai/gpt-6.2-sol');
  expect((await next.models.getAuth('openai'))?.auth.apiKey).toBe('rotated-access');
  const contents = JSON.parse(await readFile(join(dir, 'chatgpt-auth.json'), 'utf8'));
  expect(contents.credential.refresh).toBe('rotated-refresh');
  expect(fixture.refreshes).toBe(1);
  await next.close();
});

it('hides a disconnecting account immediately and revokes the latest token exactly once after rotation', async () => {
  const registry = modelRegistry({ dataDir: dir });
  const rotation = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<Response>();
  const issuer = 'https://auth.openai.com';
  try {
    await registry.chatgpt.login(interaction);
    fixture.rotating.mockReturnValueOnce(rotation.promise);
    const refresh = registry.models.getAuth('openai');
    await vi.waitFor(() => expect(fixture.refreshes).toBe(1));
    transport.mockClear().mockResolvedValueOnce(Response.json({ issuer, revocation_endpoint: issuer + '/revoke' }))
      .mockReturnValueOnce(confirmed.promise);
    const disconnect = Promise.all([registry.chatgpt.logout(), registry.chatgpt.logout()]);
    expect(registry.chatgpt.status().connected).toBe(false);
    expect(registry.catalog()).toHaveLength(1);
    expect(transport).not.toHaveBeenCalled();
    rotation.resolve();
    await refresh;
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
    expect(transport.mock.calls[1][1].body.get('token')).toBe('rotated-refresh');
    expect(await registry.models.getAuth('openai')).toBeUndefined();
    expect(await readFile(join(dir, 'chatgpt-auth.json'), 'utf8')).toContain('rotated-refresh');
    await expect(registry.chatgpt.login(interaction)).rejects.toThrow('disconnect');
    confirmed.resolve(new Response(null, { status: 400 }));
    await disconnect;
    expect(await readFile(join(dir, 'chatgpt-auth.json'), 'utf8')).not.toContain('rotated');
    expect(registry.chatgpt.status().revoked).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    rotation.resolve();
    confirmed.resolve(new Response());
    await registry.close();
  }
});

it('does not commit a grant when the authenticated model list fails or has no compatible models', async () => {
  runtime = await createRuntime({ dataDir: dir });
  transport.mockResolvedValueOnce(new Response(null, {status: 401}));
  await expect(runtime.chatgpt.login(interaction)).rejects.toThrow();
  transport.mockResolvedValueOnce(Response.json({ models: [] }));
  await expect(runtime.chatgpt.login(interaction)).rejects.toThrow(NoEligibleModels);
  expect(runtime.chatgpt.status().connected).toBe(false);
  expect(await readFile(join(dir, 'chatgpt-auth.json'), 'utf8')).not.toContain('test-only');
});

describe('age-based account discovery', () => {
  const start = Date.UTC(2026, 6, 1);
  const ttl = 5 * 60_000;
  let now: number;
  let registry: ReturnType<typeof modelRegistry>;
  const saved = async () => JSON.parse(await readFile(join(dir, 'chatgpt-auth.json'), 'utf8'));
  const listed = (slug: string, efforts: string[] = ['high']) => ({ visibility: 'list', slug, supported_reasoning_levels: efforts });

  beforeEach(async () => {
    now = start;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    fixture.validForMs = 3_600_000;
    registry = modelRegistry({ dataDir: dir });
    await registry.chatgpt.login(interaction);
  });
  afterEach(async () => { await registry.close(); vi.restoreAllMocks(); });

  it('serves the cache during one refresh and publishes the new Pi models and efforts to existing readers', async () => {
    const initial = registry.catalog();
    const reply = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(reply.promise);
    now += ttl - 1;
    expect(registry.catalog()).toEqual(initial);
    await nextTurn();
    expect(transport).toHaveBeenCalledOnce();
    now++;
    expect(registry.catalog()).toEqual(initial);
    expect(registry.defaultModel()).toBe('openai/gpt-6.2-sol');
    expect(registry.models.getModels('openai')).toHaveLength(3);
    await nextTurn();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(new Headers(transport.mock.calls[1][1].headers).get('authorization')).toBe('Bearer test-only-access');
    reply.resolve(Response.json({ models: [
      { ...listed('gpt-5.5', ['off', 'low', 'minimal', 'unknown']), display_name: 'Updated model' },
      listed('gpt-6.2-astra', ['max']), listed('unregistered'), { ...listed('gpt-5.4'), visibility: 'hide' }, listed('gpt-5.5')
    ] }));
    await nextTurn();
    const updated = registry.catalog();
    expect(updated).toMatchObject([
      { id: 'faux/faux-1' }, { id: 'openai/gpt-5.5', name: 'Updated model', thinkingLevels: ['off', 'low'] },
      { id: 'openai/gpt-6.2-astra', thinkingLevels: ['max'] }
    ]);
    expect(registry.models.getModel('openai', 'gpt-6.2-sol')).toBeUndefined();
    expect(registry.models.getModel('openai', 'gpt-5.5')?.thinkingLevelMap).toMatchObject({ off: 'none', low: 'low', high: null });
    expect(registry.defaultModel()).toBe('openai/gpt-5.5');
    expect((await saved()).credential).toMatchObject({ pipalModelsFetchedAt: now, pipalModels: [
      { id: 'gpt-5.5', efforts: ['none', 'low'] }, { id: 'gpt-6.2-astra', efforts: ['max'] }
    ] });
    await registry.close();
    registry = modelRegistry({ dataDir: dir });
    expect(registry.catalog()).toEqual(updated);
    await nextTurn();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(fixture.refreshes).toBe(0);
  });

  it('revalidates a legacy cache, retains it on failures and throttles repeated reads until retry', async () => {
    const initial = registry.catalog();
    await registry.close();
    const legacy = await saved();
    delete legacy.credential.pipalModelsFetchedAt;
    await writeFile(join(dir, 'chatgpt-auth.json'), JSON.stringify(legacy));
    registry = modelRegistry({ dataDir: dir });
    const failures = [
      () => { throw new TypeError('network unavailable'); },
      () => new Response(null, { status: 401 }), () => new Response('{'),
      () => Response.json({ data: [] }), () => Response.json({ models: [listed('gpt-5.5'), {}] }),
      () => Response.json({ models: [{ ...listed('gpt-5.5'), supported_reasoning_levels: [{}] }] }),
      () => Response.json({ models: [{ ...listed('gpt-5.5'), display_name: 'x'.repeat(1_048_576) }] })
    ];
    for (const fail of failures) {
      const calls = transport.mock.calls.length;
      transport.mockImplementationOnce(fail);
      expect(registry.catalog()).toEqual(initial);
      await nextTurn();
      expect(transport).toHaveBeenCalledTimes(calls + 1);
      expect(await saved()).toEqual(legacy);
      now += 59_999;
      expect(registry.catalog()).toEqual(initial);
      await nextTurn();
      expect(transport).toHaveBeenCalledTimes(calls + 1);
      now++;
    }
    transport.mockResolvedValueOnce(Response.json({ models: [listed('gpt-5.4')] }));
    expect(registry.catalog()).toEqual(initial);
    await nextTurn();
    expect(registry.defaultModel()).toBe('openai/gpt-5.4');
    expect((await saved()).credential.pipalModelsFetchedAt).toBe(now);
  });

  it('retains the last successful snapshot when discovery times out, even if a late body arrives', async () => {
    const original = await saved();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const late = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(late.promise);
    now += ttl;
    registry.catalog();
    await nextTurn();
    expect(timeout).toHaveBeenCalledWith(20_000);
    deadline.abort();
    late.resolve(Response.json({ models: [] }));
    await nextTurn();
    expect(await saved()).toEqual(original);
    expect(registry.defaultModel()).toBe('openai/gpt-6.2-sol');
  });

  it('publishes an authoritative empty intersection, retains the grant across restart and discovers restored access', async () => {
    for (const models of [[listed('unregistered'), { ...listed('gpt-5.5'), visibility: 'hide' }], []]) {
      now += ttl;
      transport.mockResolvedValueOnce(Response.json({ models }));
      registry.catalog();
      await nextTurn();
      expect(registry.catalog().map(model => model.id)).toEqual(['faux/faux-1']);
      expect(registry.defaultModel()).toBe('faux/faux-1');
      expect((await saved()).credential).toMatchObject({ access: 'test-only-access', pipalModels: [], pipalModelsFetchedAt: now });
      await registry.close();
      registry = modelRegistry({ dataDir: dir });
      expect(registry.chatgpt.status()).toEqual({ enabled: true, connected: true, model: '' });
    }
    now += ttl;
    transport.mockResolvedValueOnce(Response.json({ models: [listed('gpt-5.5')] }));
    registry.catalog();
    await nextTurn();
    expect(registry.defaultModel()).toBe('openai/gpt-5.5');
    expect(fixture.devices).toHaveLength(1);
  });

  it('merges discovery into a concurrently rotated grant and resolves expiring tokens through Pi', async () => {
    const reply = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(reply.promise);
    now += ttl;
    registry.catalog();
    await nextTurn();
    now = start + fixture.validForMs;
    const auth = await registry.models.getAuth('openai');
    expect(auth?.auth.apiKey).toBe('rotated-access');
    reply.resolve(Response.json({ models: [listed('gpt-5.5')] }));
    await nextTurn();
    expect((await saved()).credential).toMatchObject({
      access: 'rotated-access', refresh: 'rotated-refresh', pipalModels: [{ id: 'gpt-5.5' }], pipalModelsFetchedAt: now
    });
    // Reconnect a short-lived grant. Discovery and a chat now race to rotate it.
    fixture.validForMs = 60_000;
    await registry.chatgpt.login(interaction);
    now += ttl;
    transport.mockResolvedValueOnce(Response.json({ models: [listed('gpt-5.4')] }));
    registry.catalog();
    await registry.models.getAuth('openai');
    await nextTurn();
    expect(new Headers(transport.mock.lastCall![1].headers).get('authorization')).toBe('Bearer rotated-access');
    expect(fixture.refreshes).toBe(2);
    expect(registry.defaultModel()).toBe('openai/gpt-5.4');
  });

  it.each(['logout', 'account switch', 'close'] as const)('discards a late result after %s', async change => {
    now += ttl;
    const late = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(late.promise);
    registry.catalog();
    await nextTurn();
    const signal = transport.mock.lastCall![1].signal as AbortSignal;
    if (change === 'logout') {
      const done = registry.chatgpt.logout();
      registry.catalog();
      await done;
    } else if (change === 'account switch') {
      fixture.account = 'second';
      transport.mockResolvedValueOnce(Response.json({ models: [listed('gpt-6.2-astra')] }));
      const done = registry.chatgpt.login(interaction);
      registry.catalog();
      await done;
      expect(new Headers(transport.mock.lastCall![1].headers).get('authorization')).toBe('Bearer second-access');
    } else {
      await registry.close();
      registry.catalog();
    }
    expect(signal.aborted).toBe(true);
    const before = await saved();
    late.resolve(Response.json({ models: [listed('gpt-5.4')] }));
    await nextTurn();
    expect(await saved()).toEqual(before);
    if (change === 'logout') expect(registry.chatgpt.status().connected).toBe(false);
    if (change === 'account switch') expect(registry.defaultModel()).toBe('openai/gpt-6.2-astra');
    expect(transport).toHaveBeenCalledTimes(change === 'account switch' ? 3 : 2);
  });

  it('keeps the previous grant when a replacement sign-in has no eligible model', async () => {
    const original = await saved();
    now += ttl;
    fixture.account = 'second';
    transport.mockResolvedValueOnce(Response.json({ models: [] }));
    const login = registry.chatgpt.login(interaction);
    expect(registry.defaultModel()).toBe('openai/gpt-6.2-sol');
    await expect(login).rejects.toThrow(NoEligibleModels);
    expect(await saved()).toEqual(original);
    transport.mockResolvedValueOnce(Response.json({ models: [listed('gpt-5.5')] }));
    registry.catalog();
    await nextTurn();
    expect(new Headers(transport.mock.lastCall![1].headers).get('authorization')).toBe('Bearer test-only-access');
    expect(registry.defaultModel()).toBe('openai/gpt-5.5');
  });
});

it('isolates explicit API keys from a stored OAuth grant and checks credential-file permissions', async () => {
  const account = modelRegistry({ dataDir: dir });
  await account.chatgpt.login(interaction);
  await account.close();
  vi.stubEnv('OPENAI_API_KEY', 'explicit-test-only');
  const keyed = modelRegistry({ dataDir: dir, openaiModel: 'gpt-4.1-mini' });
  expect(keyed.chatgpt.status()).toEqual({ enabled: false, connected: false, model: '' });
  expect((await keyed.models.getAuth('openai'))?.auth.apiKey).toBe('explicit-test-only');
  await expect(keyed.chatgpt.login(interaction)).rejects.toThrow();
  await expect(keyed.chatgpt.logout()).rejects.toThrow();
  await keyed.close();
  await chmod(join(dir, 'chatgpt-auth.json'), 0o644);
  await expect(createRuntime({ dataDir: dir })).rejects.toThrow(/private regular file/);
  await chmod(join(dir, 'chatgpt-auth.json'), 0o600);
  runtime = await createRuntime({ dataDir: dir });
  expect(runtime.chatgpt.status().connected).toBe(true);
});

it('keeps a configured DeepSeek model available across ChatGPT login and logout', async () => {
  const options = { dataDir: dir, deepseekModel: 'deepseek-flash' };
  vi.stubEnv('DEEPSEEK_API_KEY', '');
  expect(() => modelRegistry(options)).toThrow(/DEEPSEEK_API_KEY/);
  vi.stubEnv('DEEPSEEK_API_KEY', 'deepseek-test-only');
  expect(() => modelRegistry({ ...options, deepseekModel: 'missing' })).toThrow(/Unknown DeepSeek model/);

  const registry = modelRegistry(options);
  try {
    await registry.chatgpt.login(interaction);
    expect(registry.catalog().filter(model => model.provider === 'deepseek').map(model => model.id))
      .toEqual(['deepseek/deepseek-flash']);
    expect(registry.chatgpt.status().connected).toBe(true);
    expect((await registry.models.getAuth('deepseek'))?.auth.apiKey).toBe('deepseek-test-only');
    await registry.chatgpt.logout();
    expect(registry.catalog().map(model => model.id)).toEqual(['faux/faux-1', 'deepseek/deepseek-flash']);
  } finally {
    await registry.close();
  }
});

it('uses the same account-restricted Pi model for request construction and the selector', async () => {
  const registry = modelRegistry({ dataDir: dir });
  try {
    await registry.chatgpt.login(interaction);
    const model = registry.models.getModel('openai', 'gpt-5.5')!;
    const requests: { reasoning?: { effort: string }; stream: boolean; store: boolean }[] = [];
    const intercept: typeof fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response('data: ' + JSON.stringify({
        type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [] }
      }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    const context = { messages: [{ role: 'user' as const, content: 'Offline fixture', timestamp: Date.now() }] };
    await registry.models.completeSimple(model, context, { fetch: intercept });
    await registry.models.completeSimple(model, context, { reasoning: 'high', fetch: intercept });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ stream: true, store: false });
    expect(requests[0]).not.toHaveProperty('reasoning');
    expect(requests[0]).not.toHaveProperty('tools', expect.arrayContaining([{ type: 'web_search' }]));
    expect(requests[1]?.reasoning?.effort).toBe('high');
  } finally { await registry.close(); }
});

it('streams granted hosted search before any answer text and restores its activity and sources from SQLite', async () => {
  const agent = { model: 'faux/faux-1', instructions: '' };
  runtime = await createRuntime({ dataDir: dir, hostedSearchEnabled: true, agent });
  await runtime.chatgpt.login(interaction);
  const { id } = await runtime.create({ model: runtime.chatgpt.status().model });
  const release = Promise.withResolvers<void>();
  const call = { type: 'web_search_call', id: 'ws_1', status: 'in_progress' };
  const search = { ...call, status: 'completed', action: { type: 'search', query: 'pi-durable' } };
  const citation = { type: 'url_citation', title: 'Pi', url: 'https://example.org/pi', start_index: 0, end_index: 2 };
  const reply = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'Pi', annotations: [citation] }] };
  transport.mockImplementationOnce(async (url, init) => {
    expect(String(url)).toBe('https://api.openai.com/v1/responses');
    expect(JSON.parse(String(init.body)).tools).toContainEqual({ type: 'web_search' });
    return new Response(new ReadableStream({
      async start(controller) {
        function send(event: object) {
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
        }
        send({ type: 'response.output_item.added', output_index: 0, item: call });
        await release.promise;
        send({ type: 'response.output_item.done', output_index: 0, item: search });
        send({ type: 'response.output_item.added', output_index: 1, item: { ...reply, content: [] } });
        send({ type: 'response.output_text.delta', output_index: 1, delta: 'Pi' });
        send({ type: 'response.output_item.done', output_index: 1, item: reply });
        send({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [search, reply] } });
        controller.close();
      }
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    await runtime.submit(id, 'Search for pi-durable', 'search-once');
    const signal = AbortSignal.timeout(4000);
    let sawStart = false;
    for await (const view of runtime.watch(id, signal)) {
      if (view.liveSearches?.some(item => item.id === call.id && item.status === 'running')) {
        expect(view.partial).toBe('');
        expect(view.liveTools).toEqual([]);
        sawStart = true;
        release.resolve();
      }
      if (view.status === 'failed') throw new Error('Search run failed');
      if (view.status === 'idle' && view.messages.some(message => message.role === 'assistant')) break;
    }
    expect(sawStart).toBe(true);
    expect(signal.aborted).toBe(false);
  } finally {
    release.resolve();
  }
  await runtime.close();
  runtime = await createRuntime({ dataDir: dir });
  const saved = await runtime.get(id);
  expect(saved.messages.at(-1)).toMatchObject({
    role: 'assistant', text: 'Pi', calls: [],
    searches: [{ id: 'ws_1', status: 'completed', query: 'pi-durable' }],
    sources: [{ url: citation.url, title: citation.title }]
  });
  expect((await runtime.sessionInfo(id)).messages.toolCalls).toBe(1);
  // The next conversation request must honor hosted search being disabled on the host.
  await runtime.close();
  runtime = await createRuntime({ dataDir: dir, hostedSearchEnabled: false, agent });
  transport.mockImplementationOnce(async (_url, init) => {
    const { input, tools } = JSON.parse(String(init.body));
    expect(tools ?? []).not.toContainEqual({ type: 'web_search' });
    expect(JSON.stringify(input)).toContain(citation.url);
    return new Response('data: ' + JSON.stringify({
      type: 'response.completed', response: { id: 'resp_2', status: 'completed', output: [] }
    }) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await runtime.submit(id, 'Continue', 'after-revocation');
  for await (const view of runtime.watch(id, AbortSignal.timeout(4000))) {
    if (view.status !== 'running') { expect(view.status).toBe('idle'); break; }
  }
});
