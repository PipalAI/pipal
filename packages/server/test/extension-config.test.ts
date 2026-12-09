import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';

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

it('adds a local module and Code Mode without losing any default capabilities', async () => {
  const defaults = (await load()).enabledExtensions;
  const config = await load('[extensions]\nadd=[" example.notes ","codemode"]\n[extensions.modules]\n"example.notes"="./notes.mjs"\nunused="./missing.mjs"');
  expect(config.enabledExtensions).toEqual([...defaults, 'example.notes', 'codemode']);
  expect(config).toMatchObject({ hostedSearchEnabled: true, delegationEnabled: true, routinesEnabled: true });
  expect(config.enabledExtensions).toEqual(expect.arrayContaining(['pipal.web-search', 'pipal.public-web', 'pipal.delegate']));
  expect(config.extensionModules).toEqual([{ name: 'example.notes', file: join(root, 'notes.mjs') }]);
  expect(console.warn).not.toHaveBeenCalled();
});

it('removes explicitly disabled defaults while retaining the remaining defaults', async () => {
  const defaults = (await load()).enabledExtensions;
  const disabled = ['pipal.web-search', 'pipal.public-web', 'pipal.delegate', 'pipal.routines'];
  const config = await load('[extensions]\ndisabled=' + JSON.stringify(disabled));
  expect(config.enabledExtensions).toEqual(defaults.filter(name => !disabled.includes(name)));
  expect(config).toMatchObject({ hostedSearchEnabled: false, delegationEnabled: false, routinesEnabled: false });
  expect(console.warn).not.toHaveBeenCalled();
});

it('uses additions and exclusions together to replace a default tool module', async () => {
  const config = await load('[extensions]\nadd=["example.clock"]\ndisabled=[" pipal.clock "]\n[extensions.modules]\n"example.clock"="./clock.mjs"');
  expect(config.enabledExtensions).not.toContain('pipal.clock');
  expect(config.enabledExtensions).toEqual(expect.arrayContaining(['example.clock', 'pipal.public-web', 'pipal.web-search', 'pipal.delegate']));
  expect(config.extensionModules).toEqual([{ name: 'example.clock', file: join(root, 'clock.mjs') }]);
});

it.each([{ enabled: [] }, { enabled: ['pipal.system-diagnostics'] }])('preserves the exact legacy allowlist $enabled and explains migration', async ({ enabled }) => {
  const config = await load('[extensions]\nenabled=' + JSON.stringify(enabled));
  expect(config.enabledExtensions).toEqual(enabled);
  expect(config).toMatchObject({ hostedSearchEnabled: false, delegationEnabled: false, routinesEnabled: false });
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
  'add=["pipal.project-shell"]\ndisabled=["pipal.bash"]',
  'add=["pipal.bash"]\ndisabled=["pipal.project-shell"]',
  'add=["unknown"]',
  'disabled=["pipal.web-seach"]'
])('rejects ambiguous or invalid extension selection: %s', async selection => {
  await expect(load('[extensions]\n' + selection)).rejects.toThrow();
});

it('canonicalizes the old shell alias before applying exclusions', async () => {
  const config = await load('[extensions]\ndisabled=["pipal.project-shell"]');
  expect(config.enabledExtensions).not.toContain('pipal.bash');
  expect(config.enabledExtensions).toContain('pipal.coding');
});

it('allows Docker configuration with defaults without pinning an extension allowlist', async () => {
  const config = await load(docker);
  expect(config.projectShell).toEqual({ image: 'node:22-bookworm', volume: 'pipal-project' });
  expect(config.enabledExtensions).toEqual(expect.arrayContaining(['pipal.coding', 'pipal.bash', 'pipal.web-search', 'pipal.public-web', 'pipal.delegate']));
  expect(console.warn).not.toHaveBeenCalled();
});

it.each([
  'disabled=["pipal.coding","pipal.bash"]',
  'enabled=["pipal.public-web"]'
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
  expect(config.extensionModules).toEqual([]);
});

it('does not read an MCP config or load a module merely because its name is disabled', async () => {
  const config = await load('[mcp]\nconfig="missing.json"\n[extensions]\ndisabled=["mcp.private","example.private"]\n[extensions.modules]\n"example.private"="./missing.mjs"');
  expect(config.mcpServers).toEqual([]);
  expect(config.extensionModules).toEqual([]);
  expect(config).toMatchObject({ hostedSearchEnabled: true, delegationEnabled: true });
});
