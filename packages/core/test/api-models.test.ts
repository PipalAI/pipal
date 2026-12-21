import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiProviders } from '../src/api-models.ts';
import { createModels } from '@earendil-works/pi-ai/models';
import { runtimeFixture } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({});
const claude = 'anthropic/claude-sonnet-4-6';
const gemini = 'google/gemini-3.5-flash';
const routed = 'openrouter/anthropic/claude-sonnet-4.6';

beforeEach(() => {
  for (const name of ['ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_CUSTOM_HEADERS', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('ANTHROPIC_API_KEY', '  claude-key  ');
  vi.stubEnv('GEMINI_API_KEY', 'google-key');
  vi.stubEnv('OPENROUTER_API_KEY', 'router-key');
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
