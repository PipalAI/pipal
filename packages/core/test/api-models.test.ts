import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiProviders } from '../src/api-models.ts';
import { createModels } from '@earendil-works/pi-ai/models';
import pipal from '../../../package.json' with { type: 'json' };
import { runtimeFixture } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({});
const claude = 'anthropic/claude-sonnet-4-6';
const gemini = 'google/gemini-3.5-flash';
const go = 'opencode-go/kimi-k3';
const routed = 'openrouter/anthropic/claude-sonnet-4.6';

beforeEach(() => {
  for (const name of ['ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_CUSTOM_HEADERS', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('ANTHROPIC_API_KEY', '  claude-key  ');
  vi.stubEnv('GEMINI_API_KEY', 'google-key');
  vi.stubEnv('OPENROUTER_API_KEY', 'router-key');
  vi.stubEnv('OPENCODE_API_KEY', 'go-key');
});
afterEach(() => vi.unstubAllEnvs());

it('requires explicit API model IDs and keeps saved chats on their original model across restarts', async () => {
  const first = await open({ apiModels: [routed, gemini, claude] });
  expect(first.models.map(m => m.id)).toEqual(['faux/faux-1', routed, gemini, claude]);
  expect(first.chatgpt.status().enabled).toBe(true);
  const chat = await first.create();
  expect(chat.model).toBe(routed);
  await first.close();

  const next = await open({ dataDir: roots[0] });
  expect(next.models.map(m => m.id)).toEqual(['faux/faux-1']);
  expect((await next.get(chat.id)).model).toBe(routed);
  await expect(next.submit(chat.id, 'hello', 'one')).rejects.toMatchObject({ status: 400 });
});

it('exposes only the selected chat models and resolves the server keys ahead of ambient credentials', async () => {
  vi.stubEnv('ANTHROPIC_OAUTH_TOKEN', 'wrong-oauth');
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'wrong-token');
  vi.stubEnv('GOOGLE_API_KEY', 'wrong-google');
  const extra = await apiProviders([routed, claude, gemini, 'openrouter/openai/gpt-5.4', 'anthropic/claude-fable-5']);
  const models = createModels();
  for (const provider of extra) models.setProvider(provider);
  expect(models.getAllModels('openrouter').map(m => m.id)).toEqual(['anthropic/claude-sonnet-4.6', 'openai/gpt-5.4']);
  expect(models.getModel('openrouter', 'openai/gpt-5')).toBeUndefined();
  expect(models.getModel('anthropic', 'claude-fable-5')?.compat).not.toHaveProperty('allowedFallbackModels', expect.anything());
  for (const [provider, key] of [['anthropic', 'claude-key'], ['google', 'google-key'], ['openrouter', 'router-key']]) {
    expect((await models.getAuth(provider))?.auth.apiKey).toBe(key);
    expect(models.getProvider(provider)?.auth.oauth).toBeUndefined();
  }
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'Authorization: Bearer other');
  await expect(models.getAuth('openrouter')).rejects.toThrow('OPENAI_CUSTOM_HEADERS');
});

it.each([
  ['opencode-go/muse-ember-1.1-free', 'OPENCODE_API_KEY', 'test', 'unsupported chat model'],
  ['opencode-go/muse-spark-1.3-contributor', 'OPENCODE_API_KEY', 'test', 'unsupported chat model'],
  [go, 'OPENCODE_API_KEY', '', 'OPENCODE_API_KEY'],
  ['antigravity/invalid', 'ANTHROPIC_API_KEY', 'test', 'Unsupported provider'],
  ['google/deep-research-preview-04-2026', 'GEMINI_API_KEY', 'test', 'unsupported chat model'],
  ['openrouter/google/gemini-2.5-flash-image', 'OPENROUTER_API_KEY', 'test', 'unsupported chat model'],
  [claude, 'ANTHROPIC_API_KEY', 'sk-ant-oat-test', 'ANTHROPIC_API_KEY'],
  [routed, 'OPENROUTER_API_KEY', ' ', 'OPENROUTER_API_KEY'],
  [routed, 'ANTHROPIC_CUSTOM_HEADERS', 'override', 'ANTHROPIC_CUSTOM_HEADERS'],
  [gemini, 'GOOGLE_GENAI_USE_VERTEXAI', 'true', 'Vertex AI']
])('rejects invalid settings for %s (%s)', async (id, name, value, message) => {
  vi.stubEnv(name, value);
  await expect(apiProviders([id])).rejects.toThrow(message);
});

it.each([
  [go, 429, { type: 'GoUsageLimitError', message: 'Go usage limit reached.' }, 'quota', 1],
  [gemini, 400, { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] }, 'authentication', 1],
  [gemini, 429, { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, check your billing details.' }, 'quota', 1],
  [gemini, 429, { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted.' }, 'rate_limit', 3],
  [claude, 400, { type: 'invalid_request_error', message: 'Set max_tokens above 500.' }, 'request_rejected', 1],
  [claude, 400, { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' }, 'quota', 1],
  [routed, 402, { code: 402, message: 'This request requires more credits. You requested up to 500 tokens.' }, 'quota', 1],
  ['openrouter/openai/gpt-5.4', 403, { code: 403, message: 'Provider returned error', metadata: { raw: 'Access denied' } }, 'request_rejected', 1],
  [routed, 404, { code: 404, message: 'No endpoints found matching your data policy.' }, 'request_rejected', 1],
  [routed, 429, { code: 429, message: 'Rate limit exceeded: free-models-per-day.' }, 'quota', 1]
] as const)('handles %s HTTP %i (%j) without exposing the provider response', async (model, status, error, reason, attempts) => {
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    error: { ...error, message: error.message + ' SECRET_MARKER' }
  }, { status }));
  using log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const runtime = await open({ apiModels: [model] });
  const { id } = await runtime.create({ model });
  await runtime.submit(id, 'Review this code', 'one', { expectedModel: model });
  await vi.waitFor(async () => expect((await runtime.get(id)).status).toBe('failed'), { timeout: 4000 });
  const chat = await runtime.get(id);
  expect(JSON.stringify([chat, log.mock.calls])).not.toContain('SECRET_MARKER');
  expect.soft(post).toHaveBeenCalledTimes(attempts);
  expect.soft(chat).toMatchObject({ error: 'model error', failureReason: reason });
  expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'model_request_failed', status, reason });
});

it('uses Go only by selection and preserves distinct chat sessions through restart', async () => {
  const requests: Request[] = [];
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    requests.push(new Request(url, init));
    const chunk = JSON.stringify({ choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }] });
    return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const apiModels = [go];
  let runtime = await open({ apiModels });
  expect(runtime.agent.model).toBe('faux/faux-1');
  const chat = await runtime.create({ model: go, title: 'Review', autoTitle: true });
  const send = async (id: string, key: string) => {
    await runtime.submit(id, 'Draft a short thank-you note', key, { expectedModel: go });
    await vi.waitFor(async () => expect((await runtime.get(id)).status).toBe('idle'));
  };
  await send(chat.id, 'one');
  await runtime.close();
  runtime = await open({ apiModels, dataDir: roots[0] });
  await send(chat.id, 'two');
  const other = await runtime.create();
  await runtime.submit(other.id, 'Local question', 'original');
  await vi.waitFor(async () => expect((await runtime.get(other.id)).status).toBe('idle'));
  await runtime.configure(other.id, { model: go });
  await expect(runtime.submit(other.id, 'Stale tab', 'three')).rejects.toMatchObject({ status: 409 });
  await send(other.id, 'three');
  expect(post).toHaveBeenCalledTimes(3);
  for (const request of requests) {
    expect(request.url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer go-key');
    expect(request.headers.get('user-agent')).toBe('pipal/' + pipal.version);
    expect(request.headers.get('x-opencode-client')).toBe('pipal');
    const body = await request.json();
    expect(body.model).toBe('kimi-k3');
    expect(body.messages[0].content).toContain('Work directly in this chat');
    expect(body.messages[0].content).not.toContain('create_routine');
    expect(JSON.stringify(body.tools ?? [])).not.toMatch(/create_routine|delegate/);
  }
  const sessions = requests.map(req => req.headers.get('x-opencode-session'));
  expect(sessions.every(Boolean)).toBe(true);
  expect(sessions[0]).toBe(sessions[1]);
  expect(sessions[2]).not.toBe(sessions[0]);
});

it('saves a partial Go answer for explicit resume instead of replaying it on restart', async () => {
  const apiModels = [go];
  let runtime = await open({ apiModels });
  const { id } = await runtime.create({ model: go });
  using post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const { signal } = new Request(url, init);
    return new Response(new ReadableStream({ start(controller) {
      const part = JSON.stringify({ choices: [{ index: 0, delta: { content: 'First draft' }, finish_reason: null }] });
      controller.enqueue(new TextEncoder().encode('data: ' + part + '\n\n'));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  await runtime.submit(id, 'Write a note', 'one', { expectedModel: go });
  await vi.waitFor(async () => expect((await runtime.get(id)).partial).toBe('First draft'));
  await runtime.close();
  runtime = await open({ dataDir: roots[0], apiModels });
  const stopped = await vi.waitFor(async () => {
    const chat = await runtime.get(id);
    expect(chat.status).toBe('stopped');
    return chat;
  });
  expect(stopped.messages.at(-1)?.text).toBe('First draft');
  expect(stopped.resumableRunId).toBeTruthy();
  await expect(runtime.resume(id, stopped.resumableRunId!)).rejects.toMatchObject({ status: 409 });
  expect(post).toHaveBeenCalledOnce();
});

it('keeps Go out of the agent default and automatic Telegram replies', async () => {
  await expect(open({ apiModels: [go], agent: { model: go, instructions: 'Review code.' } })).rejects.toThrow('Select OpenCode Go');
  using post = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected inference'));
  const send = vi.fn().mockResolvedValue(undefined);
  const runtime = await open({ apiModels: [go], directMessenger: { destination: 'test', send } });
  await runtime.receiveDirectMessage(1, '/start');
  const [chat] = await runtime.list();
  await runtime.configure(chat.id, { model: go });
  await runtime.receiveDirectMessage(2, 'Automated check');
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
    messageId: 2, text: expect.stringContaining('user-started chat')
  }), expect.anything()));
  expect(post).not.toHaveBeenCalled();
  expect((await runtime.get(chat.id)).messages).toEqual([]);
});

it('requires a pause before switching scheduled chats to Go and another model to resume', async () => {
  const runtime = await open({ apiModels: [go, claude] });
  expect(runtime.agent.model).toBe(claude);
  const { id } = await runtime.create();
  const input = { name: 'Check', prompt: 'Run checks', schedule: { kind: 'cron' as const, expression: '0 9 1 1 *', timezone: 'UTC' } };
  const task = await runtime.routines.create(id, input);
  await expect(runtime.configure(id, { model: go })).rejects.toMatchObject({ status: 409 });
  await runtime.routines.setPaused(id, task.id, true);
  await runtime.configure(id, { model: go });
  await expect(runtime.routines.setPaused(id, task.id, false)).rejects.toMatchObject({ status: 409 });
  await expect(runtime.routines.create(id, input)).rejects.toMatchObject({ status: 409 });
  expect(await runtime.routines.list(id)).toMatchObject([{ state: 'paused' }]);
  await runtime.configure(id, { model: claude });
  expect(await runtime.routines.setPaused(id, task.id, false)).toMatchObject({ state: 'active' });
});
