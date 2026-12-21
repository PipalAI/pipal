import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { selectsHostModule } from '../src/config-file.ts';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pipal-extension-config-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
async function load(source = '') {
  const path = join(root, 'pipal.toml');
  await writeFile(path, source);
  return loadConfig(path);
}

it('reads an opt-in Telegram routine destination from the host configuration', async () => {
  expect((await load()).routineChannel).toBeUndefined();
  for (const channel of ['@my_channel', '-1001234567890', -1001234567890]) {
    expect((await load('[telegram]\nroutine_channel = ' + JSON.stringify(channel))).routineChannel).toBe(String(channel));
  }
  await expect(load('[telegram]\nroutine_channel = ""')).rejects.toThrow('telegram.routine_channel');
});

it('allows private Telegram messages and routine posts to be enabled independently', async () => {
  expect((await load()).dmUserId).toBeUndefined();
  expect((await load('[telegram]\nroutine_channel = "@my_channel"')).dmUserId).toBeUndefined();
  expect(await load('[telegram]\ndm_user_id = 12345678901')).toMatchObject({ dmUserId: 12345678901, routineChannel: undefined });
  expect(await load('[telegram]\ndm_user_id = 123\nroutine_channel = "@my_channel"')).toMatchObject({ dmUserId: 123, routineChannel: '@my_channel' });
  for (const value of ['0', '-1001234567890', '"@alice"', '1.5']) {
    await expect(load('[telegram]\ndm_user_id = ' + value)).rejects.toThrow('telegram.dm_user_id');
  }
});

const docker = '\n[extensions.project_shell]\nimage="node:22-bookworm"\nvolume="pipal-project"';

const defaults = [
  'pipal.delegate', 'pipal.routines', 'pipal.questions', 'pipal.system-diagnostics', 'pipal.web-artifacts', 'pipal.clock',
  'pipal.web-search', 'pipal.public-web', 'pipal.coding', 'pipal.bash', 'shade'
];
const shade = { name: 'shade', file: resolve(import.meta.dirname, '../src/extensions/shade/notes.mjs') };

it('makes the same default extensions available locally and remotely', async () => {
  expect((await load()).enabledExtensions).toEqual(defaults);
  expect((await load('[server]\norigin="https://pipal.example.test"')).enabledExtensions).toEqual(defaults);
  expect(await load('[extensions]\ncoding_root="./project"')).toMatchObject({
    codingRoot: join(root, 'project'), extensionModules: [shade], enabledExtensions: defaults
  });
});

it('lets operators exclude or explicitly select bundled Shade', async () => {
  expect(await load('[extensions]\ndisabled=["shade"]')).toMatchObject({
    enabledExtensions: defaults.filter(name => name !== 'shade'), extensionModules: []
  });
  expect(await load('[extensions]\nenabled=["shade"]')).toMatchObject({
    enabledExtensions: ['shade'], extensionModules: [shade]
  });
});

it('needs the source host only for explicitly selected module paths', () => {
  const modules = { ' example.notes ': './notes.mjs', shade: './pinned.mjs' };
  expect(selectsHostModule({ modules })).toBe(false);
  expect(selectsHostModule({ modules, disabled: ['example.notes'] })).toBe(false);
  expect(selectsHostModule({ enabled: ['shade'] })).toBe(false);
  expect(selectsHostModule({ modules, enabled: ['pipal.clock'] })).toBe(false);
  expect(selectsHostModule({ modules, add: [42] })).toBe(false);
  expect(selectsHostModule({ modules, add: ['example.notes'] })).toBe(true);
  expect(selectsHostModule({ modules, enabled: [' shade '] })).toBe(true);
});

it('keeps pinned Shade modules under explicit operator control', async () => {
  const pin = '\n[extensions.modules]\nshade="./pinned/notes.mjs"';
  for (const selection of ['add', 'enabled']) {
    const config = await load(`[extensions]\n${selection}=["shade"]` + pin);
    expect(config.enabledExtensions.filter(name => name === 'shade')).toEqual(['shade']);
    expect(config.extensionModules).toEqual([{ name: 'shade', file: join(root, 'pinned/notes.mjs') }]);
  }
  const dormant = await load(pin);
  expect(dormant.enabledExtensions).not.toContain('shade');
  expect(dormant.extensionModules).toEqual([]);
});

it('enables delegation and workspace access independently', async () => {
  for (const [names, delegationEnabled, filesEnabled] of [
    [[], false, false],
    [['pipal.delegate'], true, false],
    [['pipal.workspace'], false, true],
    [['pipal.workspace', 'pipal.delegate'], true, true]
  ] as const) {
    const config = await load('[extensions]\nenabled=' + JSON.stringify(names) + '\nworkspace_root="./files"');
    expect(config).toMatchObject({
      delegationEnabled, workspaceRoot: filesEnabled ? join(root, 'files') : undefined
    });
  }
});

it('adds a local module and Code Mode without losing any default capabilities', async () => {
  const config = await load('[extensions]\nadd=[" example.notes ","codemode"]\n[extensions.modules]\n"example.notes"="./notes.mjs"\nunused="./missing.mjs"');
  expect(config.enabledExtensions).toEqual([...defaults, 'example.notes', 'codemode']);
  expect(config).toMatchObject({ hostedSearchEnabled: true, delegationEnabled: true, routinesEnabled: true, questionsEnabled: true });
  expect(config.extensionModules).toEqual([shade, { name: 'example.notes', file: join(root, 'notes.mjs') }]);
  expect(console.warn).not.toHaveBeenCalled();
});

it('removes explicitly disabled defaults while retaining the remaining defaults', async () => {
  const disabled = ['pipal.web-search', 'pipal.public-web', 'pipal.delegate', 'pipal.routines', 'pipal.questions'];
  const config = await load('[extensions]\ndisabled=' + JSON.stringify(disabled));
  expect(config.enabledExtensions).toEqual(defaults.filter(name => !disabled.includes(name)));
  expect(config).toMatchObject({ hostedSearchEnabled: false, delegationEnabled: false, routinesEnabled: false, questionsEnabled: false });
  expect(console.warn).not.toHaveBeenCalled();
});

it('uses additions and exclusions together to replace a default tool module', async () => {
  const config = await load('[extensions]\nadd=["example.clock"]\ndisabled=[" pipal.clock "]\n[extensions.modules]\n"example.clock"="./clock.mjs"');
  expect(config.enabledExtensions).not.toContain('pipal.clock');
  expect(config.enabledExtensions).toEqual(expect.arrayContaining(['example.clock', 'pipal.public-web', 'pipal.web-search', 'pipal.delegate']));
  expect(config.extensionModules).toEqual([shade, { name: 'example.clock', file: join(root, 'clock.mjs') }]);
});

it.each([
  { enabled: [], hostedSearchEnabled: false },
  { enabled: ['pipal.system-diagnostics'], hostedSearchEnabled: false },
  { enabled: ['pipal.public-web'], hostedSearchEnabled: false },
  { enabled: ['pipal.web-search'], hostedSearchEnabled: true }
])('preserves the strict allowlist $enabled and warns that it replaces defaults', async ({ enabled, hostedSearchEnabled }) => {
  const config = await load('[extensions]\nenabled=' + JSON.stringify(enabled));
  expect(config).toMatchObject({
    enabledExtensions: enabled, extensionModules: [], hostedSearchEnabled, delegationEnabled: false, routinesEnabled: false, questionsEnabled: false
  });
  const warning = vi.mocked(console.warn).mock.calls.flat().join(' ');
  expect(warning).toContain('extensions.enabled');
  expect(warning).toContain('defaults');
  expect(warning).toContain('extensions.add');
  expect(warning).toContain('extensions.disabled');
});

it.each([
  'enabled=[]\nadd=[]',
  'enabled=[]\ndisabled=[]',
  'enabled=["pipal.clock"]\nadd=["codemode"]',
  'enabled=["pipal.clock"]\ndisabled=["pipal.clock"]',
  'add=["codemode"," codemode "]',
  'disabled=["pipal.clock"," pipal.clock "]',
  'add=["pipal.clock"]\ndisabled=["pipal.clock"]',
  'add=["unknown"]',
  'disabled=["pipal.web-seach"]'
])('rejects ambiguous or invalid extension selection: %s', async selection => {
  await expect(load('[extensions]\n' + selection)).rejects.toThrow();
});

it('requires a root for host reads', async () => {
  await expect(load('[extensions]\nenabled=["pipal.project-read"]')).rejects.toThrow('extensions.coding_root');
});

it.each(['pipal.project-shell', 'pipal.powershell'])('rejects the retired extension %s', async name => {
  for (const key of ['enabled', 'add', 'disabled']) {
    await expect(load(`[extensions]\n${key}=[" ${name} "]`)).rejects.toThrow(name);
  }
  await expect(load(`[extensions.modules]\n"${name}"="./module.mjs"`)).rejects.toThrow(name);
});

it('configures Docker with defaults or an explicit project tool allowlist', async () => {
  const project = { image: 'node:22-bookworm', volume: 'pipal-project' };
  expect(await load(docker)).toMatchObject({ projectShell: project, enabledExtensions: defaults });
  expect(console.warn).not.toHaveBeenCalled();
  expect((await load('[extensions]\nenabled=["pipal.coding","pipal.bash"]' + docker)).projectShell).toEqual(project);
  expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('Ignored extensions.project_shell'));
});

it.each([
  'disabled=["pipal.coding","pipal.bash"]',
  'enabled=["pipal.delegate","pipal.project-read"]\ncoding_root="./project"'
])('does not configure Docker when its tools are unavailable: %s', async selection => {
  const config = await load('[extensions]\n' + selection + docker);
  expect(config.projectShell).toBeUndefined();
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Ignored extensions.project_shell'));
});

it('adds selected MCP servers without dropping default web tools or enabling other servers', async () => {
  await writeFile(join(root, 'mcp.json'), JSON.stringify({ mcpServers: {
    docs: { url: 'https://docs.example.com/mcp' },
    off: { enabled: false, command: 'unsupported-and-must-not-load' },
    unselected: { command: 'unsupported-and-must-not-load' }
  } }));
  const config = await load('[mcp]\nconfig="mcp.json"\n[extensions]\nadd=["mcp.docs","mcp.off"]');
  expect(config.mcpServers).toEqual([{ name: 'docs', url: 'https://docs.example.com/mcp' }]);
  expect(config.enabledExtensions).toEqual(expect.arrayContaining(['mcp.docs', 'pipal.web-search', 'pipal.public-web', 'pipal.delegate']));
  expect(config.enabledExtensions).not.toContain('mcp.off');
  expect(config.enabledExtensions).not.toContain('mcp.unselected');
  expect(config.extensionModules).toEqual([shade]);
});

it('does not read an MCP config or load a module merely because its name is disabled', async () => {
  const config = await load('[mcp]\nconfig="missing.json"\n[extensions]\ndisabled=["mcp.private","example.private"]\n[extensions.modules]\n"example.private"="./missing.mjs"');
  expect(config.mcpServers).toEqual([]);
  expect(config.extensionModules).toEqual([shade]);
  expect(config).toMatchObject({ hostedSearchEnabled: true, delegationEnabled: true });
});
