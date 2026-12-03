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
import { loadProfiles } from '@pipal/core/profiles';
import { loadAccessToken } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { loadExtensionModules } from '../src/extensions.ts';
import { systemDiagnosticsExtension } from '../src/system-diagnostics.ts';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pipal-host-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it('loads TOML relative to its directory and fails on unsafe or unknown settings', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[server]\nport = 4321\n[storage]\ndata_dir = "./store"\n[runtime]\ndeepseek_model = "deepseek-flash"');
  expect(await loadConfig(path)).toMatchObject({
    host: '127.0.0.1', origin: 'http://127.0.0.1:4321', dataDir: join(root, 'store'), profilesDir: join(root, 'agents'),
    deepseekModel: 'deepseek-flash', delegationEnabled: true
  });
  for (const source of ['[server]\nhost="0.0.0.0"', '[server]\norigin="http://remote.example"',
    '[server]\norigin="https://user:secret@remote.example"', '[runtime]\nmax_truns=2',
    '[extensions]\nenabled=["pipal.workspace"]', '[extensions]\nenabled=["unknown"]',
    '[extensions]\nenabled=["pipal.delegate","pipal.delegate"]', '[extensions.modules]\n"pipal.delegate"="test.mjs"',
    '[extensions.modules]\n"pipal.system-diagnostics"="test.mjs"', '[extensions.modules]\n"pipal.bash"="test.mjs"',
    '[runtime]\napi_key="secret"']) {
    await writeFile(path, source);
    await expect(loadConfig(path)).rejects.toThrow();
  }
});

it('trims config paths and names, rejects duplicate names and reports nested unknown keys', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[storage]\ndata_dir = " store "\n[extensions]\nenabled = [" example.clock "]\n[extensions.modules]\n" example.clock " = " clock.mjs "');
  await expect(loadConfig(path)).resolves.toMatchObject({
    dataDir: join(root, 'store'),
    extensionModules: [{ name: 'example.clock', file: join(root, 'clock.mjs') }]
  });
  for (const extra of ['example.clock', ' example.clock']) {
    await writeFile(path, `[extensions]\nenabled = ["example.clock", "${extra}"]`);
    await expect(loadConfig(path)).rejects.toThrow(/extensions\.enabled/);
  }
  await writeFile(path, '[extensions]\nenabled = ["example.clock"]\n[extensions.modules]\n"example.clock" = "clock.mjs"\n" example.clock " = "other.mjs"');
  await expect(loadConfig(path)).rejects.toThrow(/extensions\.modules/);
  await writeFile(path, '[extensions.project_shell]\nimage = "local"\nvolume = "volume"\nextra = true');
  await expect(loadConfig(path)).rejects.toThrow(/extensions\.project_shell\.extra/);
});

it('grants diagnostics only to Sysadmin by default and respects an explicit host allowlist', async () => {
  const path = join(root, 'settings.toml');
  const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  for (const [source, expected] of [
    ['', ['sysadmin']],
    ['[extensions]\nenabled=["pipal.delegate"]', []],
    ['[extensions]\nenabled=["pipal.system-diagnostics"]', ['sysadmin']]
  ] as const) {
    await writeFile(path, source);
    const config = await loadConfig(path);
    const profiles = await loadProfiles(profilesDir, config.enabledExtensions);
    expect(profiles.filter(p => p.extensions.includes('pipal.system-diagnostics')).map(p => p.id)).toEqual(expected);
    expect(profiles.some(profile => profile.extensions.includes('codemode'))).toBe(false);
  }
});

it('adds Code Mode to saved Sysadmin chats while enabled and removes it when disabled', async () => {
  const path = join(root, 'settings.toml');
  const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
  const codemode = createCodemodeExtension({ sandbox, models: false });
  const offered = new Map<string, string[]>();
  const start = async (enabled: boolean) => {
    const names = enabled ? [systemDiagnosticsExtension.name, codemode.name] : [systemDiagnosticsExtension.name];
    await writeFile(path, '[extensions]\nenabled=' + JSON.stringify(names));
    const config = await loadConfig(path);
    expect(config.extensionModules).toEqual([]);
    const profiles = await loadProfiles(profilesDir, config.enabledExtensions);
    expect(profiles.filter(profile => profile.extensions.includes('codemode')).map(profile => profile.id))
      .toEqual(enabled ? ['sysadmin'] : []);
    return createRuntime({
      ...config, profiles, extensions: enabled ? [systemDiagnosticsExtension, codemode] : [systemDiagnosticsExtension],
      mockResponse: ctx => {
        const user = contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '');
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
    for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) {
      if (state.status !== 'running') return state;
    }
    throw new Error('Chat run did not finish.');
  };
  let runtime = await start(false);
  try {
    const { id } = await runtime.create({ profile: 'sysadmin' });
    await submit(runtime, id, 'before opt-in');
    expect(offered.get('before opt-in')).toContain('system_overview');
    expect(offered.get('before opt-in')).not.toContain('codemode');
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
    expect(offered.get('after opt-out')).toContain('system_overview');
    expect(offered.get('after opt-out')).not.toContain('codemode');
  } finally {
    try { await runtime.close(); }
    finally { await sandbox.close(); }
  }
});

it('makes host diagnostics available through delegation in new and saved Chat conversations', async () => {
  const dataDir = join(root, 'data');
  const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  const extensions = [systemDiagnosticsExtension];
  const profiles = await loadProfiles(profilesDir, [systemDiagnosticsExtension.name]);
  const [chat, ...specialists] = profiles;
  expect(chat.delegates).toEqual(['sysadmin', 'developer', 'reviewer']);
  const question = "how's my system looking now?";
  const task = 'Measure the current Pipal host CPU, memory, and disk.';

  async function finished(runtime: PipalRuntime, id: string) {
    for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) {
      if (state.status !== 'running') return state;
    }
    throw new Error('Chat run did not finish.');
  }

  const legacy = await createRuntime({ dataDir, extensions, profiles: [
    { ...chat, delegates: undefined, instructions: 'For host measurements, direct the user to Sysadmin.' }, ...specialists
  ] });
  let savedId: string;
  try {
    ({ id: savedId } = await legacy.create({ title: 'Saved chat', thinkingLevel: 'off' }));
    await legacy.submit(savedId, 'Earlier message.', 'earlier');
    await finished(legacy, savedId);
  } finally { await legacy.close(); }

  const runtime = await createRuntime({ dataDir, profiles, extensions, mockResponse: ctx => {
    const user = ctx.messages.findLast(message => message.role === 'user');
    const result = ctx.messages.findLast(message => message.role === 'toolResult');
    const tools = getCurrentTools(ctx.messages).map(tool => tool.name);
    if (contentText(user?.content ?? '') === task) {
      expect(tools).toContain('system_overview');
      expect(tools).not.toContain('delegate');
      if (!result) return fauxAssistantMessage(fauxToolCall('system_overview', {}), { stopReason: 'toolUse' });
      expect(result.isError).toBe(false);
      const host = JSON.parse(contentText(result.content));
      return fauxAssistantMessage(`The host has ${host.logicalCpus} logical CPUs and ${host.memory.totalMiB} MiB of RAM.`);
    }
    expect(tools).toEqual(['delegate']);
    expect(getCurrentSystemPrompt(ctx.messages)).toContain(chat.instructions);
    if (!result) return fauxAssistantMessage(fauxToolCall('delegate', { profile: 'sysadmin', task }), { stopReason: 'toolUse' });
    expect(result.isError).toBe(false);
    return fauxAssistantMessage(contentText(result.content));
  } });
  try {
    const fresh = await runtime.create();
    for (const id of [fresh.id, savedId]) {
      const receipt = await runtime.submit(id, question, 'health');
      const view = await finished(runtime, id);
      const result = view.messages.find(message => message.role === 'tool');
      expect(view.profile).toBe('chat');
      expect(result).toMatchObject({ name: 'delegate', failed: false, delegation: { profile: 'sysadmin' } });
      expect(view.messages.at(-1)?.text).toMatch(/^The host has \d+ logical CPUs and \d+ MiB of RAM\.$/);
      const child = await runtime.get(result!.delegation!.conversationId);
      expect(child.messages.find(message => message.role === 'tool')?.name).toBe('system_overview');
      expect(await runtime.submit(id, question, 'health')).toEqual(receipt);
    }
    const saved = await runtime.get(savedId);
    expect(saved).toMatchObject({ title: 'Saved chat', model: 'faux/faux-1', thinkingLevel: 'off' });
    expect(saved.messages.map(message => message.text)).toContain('Local echo: Earlier message.');
    expect((await runtime.list()).map(item => item.id)).toEqual([fresh.id, savedId]);
  } finally { await runtime.close(); }
});

it('grants the optional workspace to both coding profiles and keeps review delegation available without it', async () => {
  const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  for (const enabled of [[], ['pipal.workspace']]) {
    const profiles = await loadProfiles(profilesDir, enabled);
    expect(profiles.filter(p => p.extensions.includes('pipal.workspace')).map(p => p.id))
      .toEqual(enabled.length ? ['developer', 'reviewer'] : []);
    expect(profiles.find(p => p.id === 'developer')?.delegates).toEqual(['reviewer']);
  }
});

it('grants hosted web search to Chat and Developer only when enabled', async () => {
  const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  for (const enabled of [[], ['pipal.web-search']]) {
    const profiles = await loadProfiles(profilesDir, enabled);
    expect(profiles.filter(p => p.extensions.includes('pipal.web-search')).map(p => p.id))
      .toEqual(enabled.length ? ['chat', 'developer'] : []);
  }
});

it('enables the built-in public web tools for Developer independently of hosted search', async () => {
  const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  const path = join(root, 'settings.toml');
  await writeFile(path, '[extensions]\nenabled=["pipal.public-web"]');
  const config = await loadConfig(path);
  expect(config.hostedSearchEnabled).toBe(false);
  expect(config.extensionModules).toEqual([]);
  const profiles = await loadProfiles(profilesDir, config.enabledExtensions);
  expect(profiles.filter(p => p.extensions.includes('pipal.public-web')).map(p => p.id)).toEqual(['developer']);
});

it('makes the project tools available for Settings and grants web artifacts locally and remotely', async () => {
  const path = join(root, 'settings.toml');
  const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  await writeFile(path, '[extensions]\ncoding_root="./project"');
  const config = await loadConfig(path);
  const profiles = await loadProfiles(profilesDir, config.enabledExtensions);
  expect(config.codingRoot).toBe(join(root, 'project'));
  expect(config.extensionModules).toEqual([]);
  expect(profiles.map(({ id, extensions }) => [id, extensions])).toEqual([
    ['chat', ['pipal.web-artifacts']],
    ['developer', ['pipal.web-artifacts', 'pipal.coding', 'pipal.bash']],
    ['reviewer', []],
    ['sysadmin', ['pipal.system-diagnostics']]
  ]);
  await writeFile(path, '[server]\norigin="https://pipal.example.test"');
  expect((await loadConfig(path)).enabledExtensions).toEqual(['pipal.delegate', 'pipal.system-diagnostics', 'pipal.web-artifacts', 'pipal.coding', 'pipal.bash']);
  await writeFile(path, '[extensions]\nenabled=["pipal.system-diagnostics"]');
  expect((await loadConfig(path)).enabledExtensions).toEqual(['pipal.system-diagnostics']);
});

it('honors the project tool allowlist and preserves the previous Docker opt-in', async () => {
  const path = join(root, 'settings.toml');
  const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const load = async (source: string) => {
    warn.mockClear();
    await writeFile(path, source);
    return loadConfig(path);
  };
  const project = '\n[extensions.project_shell]\nimage="pipal-project:local"\nvolume="pipal-project"';
  await expect(load('[extensions]\nenabled=["pipal.project-read"]')).rejects.toThrow('extensions.coding_root');
  expect((await load('[extensions]\ncoding_root="./project"\nenabled=["pipal.coding","pipal.bash","pipal.powershell","pipal.project-read"]')).enabledExtensions)
    .toEqual(['pipal.coding', 'pipal.bash', 'pipal.project-read']);
  expect(warn.mock.calls).toEqual([
    ['Ignored pipal.powershell: use pipal.coding and pipal.bash with a location enabled in Developer workspace settings.']
  ]);
  expect((await load('[extensions]\nenabled=["pipal.project-shell"]')).enabledExtensions).toEqual(['pipal.bash']);
  // The Docker settings alone grant nothing. Say so instead of starting without the tools in silence.
  for (const source of [project, '[extensions]\nenabled=["pipal.delegate","pipal.project-read"]\ncoding_root="./project"' + project]) {
    expect((await load(source)).projectShell).toBeUndefined();
    expect(warn.mock.calls).toEqual([
      ['Ignored extensions.project_shell: add "pipal.coding" or "pipal.bash" to extensions.enabled to use the Docker project.']
    ]);
  }
  const config = await load('[extensions]\nenabled=["pipal.coding","pipal.bash"]' + project);
  expect(warn).not.toHaveBeenCalled();
  expect(config.projectShell).toEqual({ image: 'pipal-project:local', volume: 'pipal-project' });
  const profiles = await loadProfiles(profilesDir, config.enabledExtensions);
  expect(profiles.filter(p => p.extensions.includes('pipal.bash') && p.extensions.includes('pipal.coding')).map(p => p.id)).toEqual(['developer']);
});

it('loads an enabled local module relative to the config and executes its tool through a profile', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[extensions]\nenabled=["example.clock"]\n[extensions.modules]\n"example.clock"="./clock.mjs"\nunused="./missing.mjs"');
  await cp(new URL('../../../examples/tools/clock.mjs', import.meta.url), join(root, 'clock.mjs'));
  const config = await loadConfig(path);
  const extensions = await loadExtensionModules(config.extensionModules, config.dataDir);
  expect(extensions.map(ext => ext.name)).toEqual(['example.clock']);
  const profile = { id: 'test', name: 'Test', model: 'faux/faux-1', instructions: '', extensions: ['example.clock'] };
  const runtime = await createRuntime({ ...config, profiles: [profile], extensions, mockResponse: ctx =>
    ctx.messages.some(m => m.role === 'toolResult') ? fauxAssistantMessage('Finished.')
      : fauxAssistantMessage(fauxToolCall('current_time', {}), { stopReason: 'toolUse' }) });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Get the time.', 'clock-request');
    for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
      if (view.status !== 'running') {
        expect(view.messages.find(m => m.role === 'tool')).toMatchObject({ name: 'current_time', text: expect.stringMatching(/^\d{4}-/) });
        return;
      }
    }
    throw new Error('Clock run did not finish.');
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

it('enables delegation and workspace access independently', async () => {
  const path = join(root, 'settings.toml');
  for (const [names, delegationEnabled, filesEnabled] of [
    [[], false, false],
    [['pipal.delegate'], true, false],
    [['pipal.workspace'], false, true],
    [['pipal.workspace', 'pipal.delegate'], true, true]
  ] as const) {
    await writeFile(path, '[extensions]\nenabled=' + JSON.stringify(names) + '\nworkspace_root="./files"');
    expect(await loadConfig(path)).toMatchObject({
      delegationEnabled, workspaceRoot: filesEnabled ? join(root, 'files') : undefined
    });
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
    const signal = AbortSignal.timeout(5000);
    for await (const view of original.watch(id, signal)) {
      if (view.messages.some(msg => msg.role === 'assistant') && view.status === 'idle') break;
    }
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
