import { chmod, cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { createRuntime, type PipalRuntime } from '@pipal/core';
import { loadAgent } from '@pipal/core/agent';
import { withoutRequestTime } from '../../core/src/request-time.ts';
import { loadAccessToken } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { loadExtensionModules } from '../src/extensions.ts';
import { systemDiagnosticsExtension } from '../src/system-diagnostics.ts';
import { clockExtension } from '../src/clock.ts';
import { publicWebExtension } from '../src/public-web.ts';

const instructionsFile = fileURLToPath(new URL('../../../agents/chat.md', import.meta.url));
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pipal-host-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function finished(runtime: PipalRuntime, id: string) {
  for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) {
    if (state.status !== 'running') return state;
  }
  throw new Error('Chat run did not finish.');
}

it('loads TOML relative to its directory and fails on unsafe or unknown settings', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[server]\nport = 4321\n[storage]\ndata_dir = "./store"\n[runtime]\ndeepseek_model = "deepseek-flash"\napi_models = ["openrouter/anthropic/claude-sonnet-4.6"]');
  expect(await loadConfig(path)).toMatchObject({
    host: '127.0.0.1', origin: 'http://127.0.0.1:4321', dataDir: join(root, 'store'), agentInstructions: join(root, 'agents/chat.md'),
    deepseekModel: 'deepseek-flash', apiModels: ['openrouter/anthropic/claude-sonnet-4.6'], delegationEnabled: true
  });
  for (const source of ['[server]\nhost="0.0.0.0"', '[server]\norigin="http://remote.example"',
    '[server]\norigin="https://user:secret@remote.example"', '[runtime]\nmax_truns=2',
    '[extensions]\nenabled=["pipal.workspace"]', '[extensions]\nenabled=["unknown"]',
    '[extensions.modules]\n"pipal.delegate"="test.mjs"',
    '[extensions.modules]\n"pipal.system-diagnostics"="test.mjs"', '[extensions.modules]\n"pipal.bash"="test.mjs"',
    '[runtime]\napi_models=["missing-provider"]', '[runtime]\napi_models=["google/a","google/a"]',
    '[runtime]\napi_key="secret"', '[profiles]\ndir="agents"']) {
    await writeFile(path, source);
    await expect(loadConfig(path)).rejects.toThrow();
  }
});

it('trims config paths and names, rejects duplicate names and reports nested unknown keys', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[storage]\ndata_dir = " store "\n[agent]\ninstructions = " instructions.md "\n[extensions]\nenabled = [" example.clock "]\n[extensions.modules]\n" example.clock " = " clock.mjs "');
  await expect(loadConfig(path)).resolves.toMatchObject({
    dataDir: join(root, 'store'), agentInstructions: join(root, 'instructions.md'),
    extensionModules: [{ name: 'example.clock', file: join(root, 'clock.mjs') }]
  });
  for (const extra of ['pipal.delegate', ' pipal.delegate']) {
    await writeFile(path, `[extensions]\nenabled = ["pipal.delegate", "${extra}"]`);
    await expect(loadConfig(path)).rejects.toThrow(/extensions\.enabled/);
  }
  await writeFile(path, '[extensions]\nenabled = ["example.clock"]\n[extensions.modules]\n"example.clock" = "clock.mjs"\n" example.clock " = "other.mjs"');
  await expect(loadConfig(path)).rejects.toThrow(/extensions\.modules/);
  await writeFile(path, '[extensions.project_shell]\nimage = "local"\nvolume = "volume"\nextra = true');
  await expect(loadConfig(path)).rejects.toThrow(/extensions\.project_shell\.extra/);
});

it('offers no tools under an empty allowlist', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[extensions]\nenabled=[]');
  const config = await loadConfig(path);
  const agent = await loadAgent(instructionsFile);
  let offered: string[] | undefined;
  let prompt = '';
  const runtime = await createRuntime({
    ...config, agent, mockResponse: ctx => {
      offered = getCurrentTools(ctx.messages).map(tool => tool.name);
      prompt = getCurrentSystemPrompt(ctx.messages);
      return fauxAssistantMessage('Done.');
    }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Check available tools.', 'tools');
    await finished(runtime, id);
    expect(offered).toEqual([]);
    expect(prompt).not.toMatch(/create_routine|wait_delegate|Bash|read_url|publish_web_artifact|system_overview/);
  } finally { await runtime.close(); }
});

it('adds Code Mode to saved chats while enabled and removes it when disabled', async () => {
  const path = join(root, 'settings.toml');
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
  const codemode = createCodemodeExtension({ sandbox, models: false });
  const offered = new Map<string, string[]>();
  const start = async (enabled: boolean) => {
    const names = enabled ? [systemDiagnosticsExtension.name, codemode.name] : [systemDiagnosticsExtension.name];
    await writeFile(path, '[extensions]\nenabled=' + JSON.stringify(names));
    const config = await loadConfig(path);
    expect(config.extensionModules).toEqual([]);
    const agent = await loadAgent(instructionsFile);
    return createRuntime({
      ...config, agent, extensions: enabled ? [systemDiagnosticsExtension, codemode] : [systemDiagnosticsExtension],
      mockResponse: ctx => {
        const message = ctx.messages.findLast(message => message.role === 'user');
        const user = contentText(message ? withoutRequestTime(message) : '');
        const tools = getCurrentTools(ctx.messages).map(tool => tool.name);
        offered.set(user, tools);
        const result = ctx.messages.at(-1);
        if (result?.role === 'toolResult') return fauxAssistantMessage(contentText(result.content));
        if (user !== 'combine diagnostics' || !tools.includes('codemode')) return fauxAssistantMessage('Done.');
        return fauxAssistantMessage(fauxToolCall('codemode', {
          code: `
            const [a, b] = await Promise.all([tools.system_overview({}), tools.system_overview({})]);
            text([JSON.parse(a).logicalCpus, JSON.parse(b).logicalCpus].join(" + "));
          `
        }), { stopReason: 'toolUse' });
      }
    });
  };
  const submit = async (runtime: PipalRuntime, id: string, prompt: string) => {
    await runtime.submit(id, prompt, prompt);
    return finished(runtime, id);
  };
  let runtime = await start(false);
  try {
    const { id } = await runtime.create({});
    await submit(runtime, id, 'before opt-in');
    const diagnostics = systemDiagnosticsExtension.tools!.map(tool => tool.name);
    expect(offered.get('before opt-in')).toEqual(diagnostics);
    await runtime.close();

    runtime = await start(true);
    const view = await submit(runtime, id, 'combine diagnostics');
    expect(offered.get('combine diagnostics')).toEqual(expect.arrayContaining(['system_overview', 'codemode']));
    expect(view.messages.filter(message => message.role === 'tool')).toEqual([
      expect.objectContaining({ name: 'codemode', failed: false, text: expect.stringMatching(/\d+ \+ \d+/) })
    ]);
    await runtime.close();

    runtime = await start(false);
    await submit(runtime, id, 'after opt-out');
    expect(offered.get('after opt-out')).toEqual(diagnostics);
  } finally {
    try { await runtime.close(); }
    finally { await sandbox.close(); }
  }
});

it('offers the clock, web fallback and enabled app tools together without specialist routing', async () => {
  const save = vi.fn(async () => ({ output: [{ type: 'text' as const, text: 'Saved note 42.' }] }));
  const notes = { name: 'mcp.notes', tools: [{ name: 'save_note', description: 'Save a note.', parameters: { type: 'object', properties: {} }, execute: save }] };
  const extensions = [clockExtension, publicWebExtension, notes];
  const agent = await loadAgent(instructionsFile);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Title: Hacker News\nContent: A recent story', { headers: { 'content-type': 'text/plain' } }));
  const calls = [fauxToolCall('current_time', {}), fauxToolCall('read_url', { url: 'https://news.ycombinator.com/newest' }), fauxToolCall('save_note', {})];
  const offered: string[][] = [];
  const runtime = await createRuntime({
    dataDir: join(root, 'data'), agent, extensions, delegationEnabled: false, routinesEnabled: false,
    mockResponse: ctx => {
      offered.push(getCurrentTools(ctx.messages).map(tool => tool.name));
      const call = calls[ctx.messages.filter(message => message.role === 'toolResult').length];
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Saved.');
    }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Read the latest HN stories and save a note.', 'research-note');
    const view = await finished(runtime, id);
    for (const tools of offered) expect(tools).toEqual(['current_time', 'search_public_web', 'read_url', 'save_note']);
    const results = view.messages.filter(message => message.role === 'tool');
    expect(results.map(result => [result.name, result.failed])).toEqual([['current_time', false], ['read_url', false], ['save_note', false]]);
    expect(Date.parse(results[0].text)).not.toBeNaN();
    expect(save).toHaveBeenCalledOnce();
  } finally { await runtime.close(); }
});

function modelResponse(id: string, ...output: { type: string }[]) {
  const events = [
    ...output.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item: item.type === 'message' ? { ...item, content: [] } : item },
      { type: 'response.output_item.done', output_index, item }
    ]),
    { type: 'response.completed', response: { id, status: 'completed', output } }
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'Content-Type': 'text/event-stream' } });
}

it('lets the model open a supplied URL natively without calling Jina', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'sk-offline-test');
  const url = 'https://example.org/guide';
  const search = { id: 'ws_1', type: 'web_search_call', status: 'completed', action: { type: 'open_page', url } };
  const answer = { id: 'msg_1', type: 'message', role: 'assistant', content: [
    { type: 'output_text', text: 'The guide covers setup.', annotations: [] }
  ] };
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(modelResponse('resp_1', search, answer));
  const runtime = await createRuntime({
    dataDir: root, agent: await loadAgent(instructionsFile), openaiModel: 'gpt-5.5', hostedSearchEnabled: true,
    extensions: [publicWebExtension], delegationEnabled: false, routinesEnabled: false
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Summarize ' + url, 'read-page');
    const view = await finished(runtime, id);
    expect(view.messages.at(-1)).toMatchObject({ text: 'The guide covers setup.', searches: [{ action: 'open_page', url }] });
    expect(request).toHaveBeenCalledExactlyOnceWith('https://api.openai.com/v1/responses', expect.anything());
    const body = JSON.parse(String(request.mock.calls[0][1]?.body));
    expect(body.tool_choice ?? 'auto').toBe('auto');
    expect(JSON.stringify(body.input)).toMatch(/read_url.{0,50}last resort/);
    expect(body.tools).toEqual([{ type: 'web_search' }, expect.objectContaining({
      name: 'read_url', description: expect.stringContaining('only when')
    })]);
  } finally { await runtime.close(); }
});

it('switches between native search and Exa per request and rejects stale Exa calls', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'sk-offline-test');
  const queries: string[] = [];
  const offers: string[][] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url) === 'https://mcp.exa.ai/mcp') {
      queries.push(body.params.arguments.query);
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [
        { type: 'text', text: 'No search results found. Please try a different query.' }
      ] } });
    }
    expect(String(url)).toBe('https://api.openai.com/v1/responses');
    const n = offers.push(body.tools.map((tool: { name?: string; type: string }) => tool.name ?? tool.type));
    // Replay a function seen on an earlier turn even after the host stops advertising it.
    const item = n % 2
      ? { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name: 'search_public_web',
          arguments: JSON.stringify({ query: 'query ' + n }) }
      : { type: 'message', id: 'msg_' + n, role: 'assistant', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] };
    return modelResponse('resp_' + n, item);
  });
  const runtime = await createRuntime({
    dataDir: root, openaiModel: 'gpt-5', hostedSearchEnabled: true, extensions: [publicWebExtension],
    delegationEnabled: false, routinesEnabled: false
  });
  try {
    const { id } = await runtime.create();
    for (const thinkingLevel of ['minimal', 'high', 'minimal'] as const) {
      await runtime.configure(id, { thinkingLevel });
      await runtime.submit(id, 'Search again.', 'search-' + offers.length);
      expect((await finished(runtime, id)).status).toBe('idle');
    }
    const fallback = ['search_public_web', 'read_url'];
    const native = ['web_search', 'read_url'];
    expect(offers).toEqual([fallback, fallback, native, native, fallback, fallback]);
    expect(queries).toEqual(['query 1', 'query 5']);
    const calls = (await runtime.get(id)).messages.filter(message => message.role === 'tool');
    expect(calls.map(call => call.failed)).toEqual([false, true, false]);
    expect(calls[1].text).toContain('built-in web search');
  } finally { await runtime.close(); }
});

it('loads an enabled local module relative to the config and executes its tool through the agent', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[extensions]\nenabled=["example.clock"]\n[extensions.modules]\n"example.clock"="./clock.mjs"\nunused="./missing.mjs"');
  await cp(new URL('../../../examples/tools/clock.mjs', import.meta.url), join(root, 'clock.mjs'));
  const config = await loadConfig(path);
  const extensions = await loadExtensionModules(config.extensionModules, config.dataDir);
  expect(extensions.map(ext => ext.name)).toEqual(['example.clock']);
  const agent = { model: 'faux/faux-1', instructions: '' };
  const runtime = await createRuntime({ ...config, agent, extensions, mockResponse: ctx =>
    ctx.messages.some(m => m.role === 'toolResult') ? fauxAssistantMessage('Finished.')
      : fauxAssistantMessage(fauxToolCall('current_time', {}), { stopReason: 'toolUse' }) });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Get the time.', 'clock-request');
    const view = await finished(runtime, id);
    expect(view.messages.find(m => m.role === 'tool')).toMatchObject({ name: 'current_time', text: expect.stringMatching(/^\d{4}-/) });
  } finally { await runtime.close(); }
});

it('reports the offending module when its export is invalid', async () => {
  const file = join(root, 'broken.mjs');
  await writeFile(file, 'export default {name:"example.broken", tools: [{}]}');
  await expect(loadExtensionModules([{ name: 'example.broken', file }], root)).rejects.toThrow(/example\.broken.*broken\.mjs/);
  const clock = new URL('../../../examples/tools/clock.mjs', import.meta.url);
  const other = join(root, 'clock.mjs');
  await cp(clock, other);
  await expect(loadExtensionModules([{ name: 'other', file: other }], root)).rejects.toThrow(/Expected the exported name to be other/);
});

it('rejects unknown module fields and checks callable tool fields while keeping extra tool metadata', async () => {
  const name = 'example.fields';
  const tool = '{ name: "clock", description: "Clock", parameters: {}, execute() {}, replay: "safe" }';
  const fields = [
    `tools: [${tool}], extra: true`,
    `tools: [${tool}], namespace: { name: "tools", description: "Tools", extra: true }`,
    `tools: [${tool.replace('execute() {}', 'execute: true')}]`,
    `tools: [${tool}]`
  ];
  for (const [index, content] of fields.entries()) {
    const file = join(root, `fields-${index}.mjs`);
    await writeFile(file, `export default {name: "${name}", ${content}}`);
    const loaded = loadExtensionModules([{ name, file }], root);
    if (index === fields.length - 1) await expect(loaded).resolves.toMatchObject([{ tools: [{ replay: 'safe' }] }]);
    else await expect(loaded).rejects.toThrow(/Could not load extension example\.fields/);
  }
});

it('gives a module that exports a function a private directory under the data directory', async () => {
  const file = join(root, 'notes.mjs');
  await writeFile(file, `export default async ({ dataDir }) => ({ name: 'example.notes', tools: [{
    name: 'where', description: dataDir, parameters: { type: 'object' }, async execute() { return { output: [] }; } }] });`);
  const data = join(root, 'data');
  const [notes] = await loadExtensionModules([{ name: 'example.notes', file }], data);
  const dir = join(data, 'extensions', 'example.notes');
  expect(notes?.tools?.[0]?.description).toBe(dir);
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  for (const name of ['..', 'a/b']) {
    await expect(loadExtensionModules([{ name, file }], data)).rejects.toThrow(/without slashes or dot segments/);
  }
});

it('creates a private token, reuses it, and rejects broad file permissions', async () => {
  const token = await loadAccessToken(root);
  const path = join(root, 'access-token');
  expect(token).toHaveLength(43);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await loadAccessToken(root)).toBe(token);
  await chmod(path, 0o644);
  await expect(loadAccessToken(root)).rejects.toThrow(/permissions/);
});

it('opens an independent quiesced copy and preserves receipts, settings and history', async () => {
  const dataDir = join(root, 'data');
  const original = await createRuntime({ dataDir });
  const { id } = await original.create({ title: 'Backup check' });
  let receipt;
  try {
    receipt = await original.submit(id, 'example', 'backup-request');
    await finished(original, id);
    await loadAccessToken(dataDir);
  } finally { await original.close(); }
  const restore = join(root, 'restore');
  await cp(dataDir, restore, { recursive: true });
  const restored = await createRuntime({ dataDir: restore });
  try {
    const view = await restored.get(id);
    expect(view.title).toBe('Backup check');
    expect(view.messages.map(msg => msg.text)).toEqual(['example', 'Local echo: example']);
    expect(await restored.submit(id, 'example', 'backup-request')).toEqual(receipt);
    expect(await loadAccessToken(restore)).toBe((await readFile(join(dataDir, 'access-token'), 'utf8')).trim());
  } finally { await restored.close(); }
});

it('acquires the store lease before running module setup and releases it after failed setup', async () => {
  const dataDir = join(root, 'data');
  const setup = vi.fn(async () => { throw new Error('Module setup failed.'); });
  const owner = await createRuntime({ dataDir });
  try {
    await expect(createRuntime({ dataDir }, setup)).rejects.toThrow('Another Pipal process');
    expect(setup).not.toHaveBeenCalled();
  } finally { await owner.close(); }
  await expect(createRuntime({ dataDir }, setup)).rejects.toThrow('Module setup failed.');
  const reopened = await createRuntime({ dataDir });
  await reopened.close();
});

it('loads a Pi prompt section with its Code Mode namespace', async () => {
  const file = join(root, 'guide.mjs');
  await writeFile(file, `export default { name: 'example.guide', namespace: { name: 'guide', description: 'Guidance' },
    sections: [{ key: 'guide', render: () => 'Use metric units.' }] };`);
  const [module] = await loadExtensionModules([{ name: 'example.guide', file }], root);
  expect(module.namespace?.name).toBe('guide');
  expect(module.sections?.[0].key).toBe('guide');
});

it.skipIf(process.platform === 'win32')('requires private permissions before opening an existing data directory', async () => {
  await chmod(root, 0o755);
  await expect(createRuntime({ dataDir: root })).rejects.toThrow('0700');
});
