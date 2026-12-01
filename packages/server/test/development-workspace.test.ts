import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRuntime, type PipalRuntime } from '@pipal/core';
import { loadConfig } from '../src/config.ts';
import { createDevelopmentTools } from '../src/development-workspace.ts';
import { loadWorkspaceLocations } from '../src/workspace-locations.ts';

it('opts into named SSH projects once and rejects ambiguous backend or directory settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pipal-development-config-'));
  const path = join(dir, 'config.toml');
  const stanza = '[extensions.development_workspace]\nhost = "build"\nssh_config = "ssh.conf"\n';
  try {
    await writeFile(path, stanza + 'projects = { source = "/srv/source" }');
    const cfg = await loadConfig(path);
    expect(cfg.developmentWorkspace).toMatchObject({ host: 'build', user: 'pipal-dev', ssh_config: join(dir, 'ssh.conf') });
    expect(cfg.enabledExtensions).toEqual(expect.arrayContaining(['pipal.coding', 'pipal.bash']));
    await writeFile(path, stanza + 'projects_root = "/srv/projects"');
    expect((await loadConfig(path)).developmentWorkspace?.projects_root).toBe('/srv/projects');
    await writeFile(path, stanza + 'projects_root = "../projects"');
    await expect(loadConfig(path)).rejects.toThrow('canonical absolute');
    for (const projects of ['{}', '{ a = "relative" }', '{ a = "/srv/../src" }', '{ a = "/src", b = "/src" }']) {
      await writeFile(path, stanza + 'projects = ' + projects);
      await expect(loadConfig(path)).rejects.toThrow();
    }
    await writeFile(path, stanza + 'projects = { source = "/src" }\n[extensions.project_shell]\nimage = "img"\nvolume = "project"');
    await expect(loadConfig(path)).rejects.toThrow('Choose either');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Point this at an explicitly provisioned test account. Exercise the actual SSH transport,
// file helpers, container engine and reopening the durable store between chats.
const configFile = process.env.PIPAL_TEST_DEVELOPMENT_CONFIG;
it.skipIf(!configFile)('reads and writes the same checkout and reaches a detached Docker service after reopening Pipal', async () => {
  const cfg = await loadConfig(configFile);
  const profile = { id: 'developer', name: 'Developer', instructions: 'Run the requested check.', extensions: ['pipal.bash', 'pipal.coding'] };
  const dataDir = await mkdtemp(join(tmpdir(), 'pipal-development-live-'));
  const token = 'pipal-check-' + randomUUID();
  const file = token + '/index.html';
  let next: ReturnType<typeof fauxToolCall>;
  let runtime: PipalRuntime | undefined;
  let chat = '';
  async function connect(reopening = false) {
    const project = await loadWorkspaceLocations({ ...cfg, dataDir }, [profile]);
    runtime = await createRuntime({ dataDir, ...project, mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Finished.') : fauxAssistantMessage(next, { stopReason: 'toolUse' }) });
    if (!reopening) {
      expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null });
      await runtime.setWorkspaceSettings({ revision: 0, enabled: ['ssh'], defaultLocation: 'ssh' });
    }
    const binding = project.workspaceApproval.locations.binding('ssh');
    if (!binding?.openProject) throw new Error('Configure a working development workspace for this test.');
    expect(runtime.profiles[0].projects?.includes(token)).toBe(reopening);
    const input = { profile: 'developer', project: token, yolo: true };
    const key = randomUUID();
    const [first, retry] = await Promise.all([runtime.create(input, key), runtime.create(input, key)]);
    expect(retry.id).toBe(first.id);
    expect(first.project).toBe(token);
    expect(runtime.profiles[0].projects?.filter(name => name === token)).toEqual([token]);
    chat = first.id;
    return binding.projects!.find(item => item.id === token)!.directory;
  }
  async function call(tool: string, args: Parameters<typeof fauxToolCall>[1]) {
    next = fauxToolCall(tool, args);
    await runtime!.submit(chat, tool, randomUUID());
    for await (const state of runtime!.watch(chat, AbortSignal.timeout(180_000))) {
      if (state.status === 'running') continue;
      const result = state.messages.findLast(m => m.role === 'tool');
      expect(result?.failed, result?.text ?? state.error).toBe(false);
      return result!.text;
    }
    throw new Error('Tool did not finish.');
  }
  try {
    const directory = await connect();
    await call('write', { path: file, content: token });
    // Exercise the projects_root setup in our own temporary directory, including occupied names.
    await call('bash', { command: `mkdir ${token}/Existing && touch ${token}/taken && ln -s .. ${token}/link` });
    const projects_root = join(directory, token);
    const tools = await createDevelopmentTools({ ...cfg.developmentWorkspace!, projects: undefined, projects_root });
    expect(tools.projects.map(p => p.id)).toEqual(['Existing']);
    for (const name of ['taken', 'link']) await expect(tools.openProject(name)).rejects.toMatchObject({ status: 409 });
    await tools.openProject('Nested App');
    expect(tools.projects.map(p => p.id)).toEqual(['Existing', 'Nested App']);
    const aliased = await createDevelopmentTools({ ...cfg.developmentWorkspace!, projects_root,
      projects: { Existing: join(projects_root, 'Nested App') } });
    expect(aliased.projects.map(p => [p.id, p.directory])).toEqual([['Existing', join(projects_root, 'Nested App')]]);
    await expect(aliased.openProject('Nested App')).rejects.toThrow('already available as “Existing”');
    // Docker picks an unused loopback port. The service serves the exact file written above.
    await call('bash', { command: `docker run -d --name ${token} -p 127.0.0.1::8080 -v "$PWD/${token}:/www:ro" busybox:1.37 httpd -f -p 8080 -h /www`, timeout: 120 });
    await runtime!.close();
    await connect(true);
    expect(await call('read', { path: file })).toContain(token);
    const probe = `curl -fsS --max-time 8 "http://$(docker port ${token} 8080/tcp)/"`;
    expect(await call('bash', { command: probe })).toContain(token);
    await call('bash', { command: `docker stop ${token} && docker start ${token}` });
    expect(await call('bash', { command: probe })).toContain(token);
  } finally {
    try {
      if (runtime && chat) await call('bash', { command: [
        `docker rm -f ${token} >/dev/null 2>&1 || true`,
        `rm -f -- ${file} ${token}/taken ${token}/link`,
        `rmdir -- "${token}/Nested App" ${token}/Existing ${token} 2>/dev/null || true`,
        `[ "$(basename -- "$PWD")" = "${token}" ] && rmdir -- "$PWD"`
      ].join('\n') });
    } finally {
      await runtime?.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}, 300_000);
