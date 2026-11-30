import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuthInteraction, LoginOptions, OAuthCredential } from '@earendil-works/pi-ai';
import { createRuntime, NoEligibleModels, type PipalRuntime } from '../src/index.ts';
import { modelRegistry } from '../src/models.ts';

const fixture = vi.hoisted(() => ({ devices: [] as string[], refreshes: 0 }));
vi.mock('@earendil-works/pi-ai/providers/openai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-ai/providers/openai')>();
  return { openaiProvider() {
    const base = actual.openaiProvider();
    return { ...base, auth: { ...base.auth, oauth: { ...base.auth.oauth!,
      async login(_interaction: AuthInteraction, options: LoginOptions): Promise<OAuthCredential> {
        expect(options.agentName).toBe('Pipal');
        fixture.devices.push(options.getDeviceId!());
        return { type: 'oauth', access: 'test-only-access', refresh: 'test-only-refresh', expires: Date.now() + 60_000 };
      },
      async refresh(credential: OAuthCredential): Promise<OAuthCredential> {
        expect(credential.refresh).toBe('test-only-refresh');
        fixture.refreshes++;
        return { type: 'oauth', access: 'rotated-access', refresh: 'rotated-refresh', expires: Date.now() + 3_600_000 };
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
  expect(runtime.profiles[0].model).toBe(runtime.chatgpt.status().model);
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
  await runtime.chatgpt.logout();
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

it('does not commit a grant when the authenticated model list fails or has no compatible models', async () => {
  runtime = await createRuntime({ dataDir: dir });
  transport.mockResolvedValueOnce(new Response(null, {status: 401}));
  await expect(runtime.chatgpt.login(interaction)).rejects.toThrow();
  transport.mockResolvedValueOnce(Response.json({ models: [] }));
  await expect(runtime.chatgpt.login(interaction)).rejects.toThrow(NoEligibleModels);
  expect(runtime.chatgpt.status().connected).toBe(false);
  expect(await readFile(join(dir, 'chatgpt-auth.json'), 'utf8')).not.toContain('test-only');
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
  const profile = { id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: ['pipal.web-search'] };
  runtime = await createRuntime({ dataDir: dir, hostedSearchEnabled: true, profiles: [profile] });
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
  // Even when enabled on the host, the next conversation request must honor a revoked grant.
  await runtime.close();
  runtime = await createRuntime({ dataDir: dir, hostedSearchEnabled: true, profiles: [{ ...profile, extensions: [] }] });
  transport.mockImplementationOnce(async (_url, init) => {
    expect(JSON.parse(String(init.body)).tools ?? []).not.toContainEqual({ type: 'web_search' });
    return new Response('data: ' + JSON.stringify({
      type: 'response.completed', response: { id: 'resp_2', status: 'completed', output: [] }
    }) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await runtime.submit(id, 'Continue', 'after-revocation');
  for await (const view of runtime.watch(id, AbortSignal.timeout(4000))) {
    if (view.status !== 'running') { expect(view.status).toBe('idle'); break; }
  }
});
