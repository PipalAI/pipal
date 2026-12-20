import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import pipal from '../../../package.json' with { type: 'json' };

const { createServer, createRuntime, loadConfig } = vi.hoisted(() => ({
  createServer: vi.fn(),
  createRuntime: vi.fn(),
  loadConfig: vi.fn()
}));

vi.mock('node:http', async importOriginal => ({ ...await importOriginal<typeof import('node:http')>(), createServer }));
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  mkdir: async () => {},
  realpath: async (path: string) => path,
  readFile: async () => '/'
}));
vi.mock('@pipal/core', async importOriginal => ({ ...await importOriginal<typeof import('@pipal/core')>(), createRuntime }));
vi.mock('../src/config.ts', () => ({ loadConfig }));
vi.mock('../src/auth.ts', () => ({ loadAccessToken: async () => 'test-token' }));
vi.mock('../src/app.ts', () => ({ createApp: () => ({ fetch: vi.fn(), closeProviderLogin: vi.fn() }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock('@earendil-works/pi-ai/api/openai-responses');
  vi.doUnmock('@earendil-works/pi-ai/api/openai-completions');
  vi.resetModules();
});

it.each([
  { models: { openaiModel: 'gpt-5.5', deepseekModel: 'deepseek-flash' }, connected: false, expected: [1, 1] },
  { models: { deepseekModel: 'deepseek-flash' }, connected: false, expected: [0, 1] },
  { models: {}, connected: true, expected: [1, 0] },
  { models: {}, connected: false, expected: [0, 0] }
])('preloads only configured transports after listening ($models, connected=$connected)', async ({ models, connected, expected }) => {
  const responses = vi.fn(() => ({}));
  const completions = vi.fn(() => ({}));
  vi.doMock('@earendil-works/pi-ai/api/openai-responses', responses);
  vi.doMock('@earendil-works/pi-ai/api/openai-completions', completions);
  vi.stubEnv('PIPAL_PASSKEY_RECOVERY', '0');
  vi.spyOn(process, 'umask').mockReturnValue(0o077);
  const ready = Promise.withResolvers<void>();
  const log = vi.spyOn(console, 'info').mockImplementation(() => ready.resolve());
  const starting = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const server = Object.assign(new EventEmitter(), { listen: () => starting.resolve() });
  createServer.mockReturnValue(server);
  loadConfig.mockResolvedValue({
    ...models, dataDir: '/tmp/pipal-startup-store', enabledExtensions: [], mcpServers: [], authMode: 'token'
  });
  createRuntime.mockResolvedValue({
    chatgpt: { status: () => ({ connected }) }, closed: new Promise(() => {}), close: () => closed.resolve()
  });

  const { start } = await import('../src/main.ts');
  const running = start();
  await starting.promise;
  try {
    expect([responses.mock.calls.length, completions.mock.calls.length]).toEqual([0, 0]);
    server.emit('listening');
    await ready.promise;
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'ready', version: pipal.version });
    await vi.dynamicImportSettled();
    expect([responses.mock.calls.length, completions.mock.calls.length]).toEqual(expected);
  } finally {
    server.emit('close');
    await closed.promise;
    await running;
  }
});
