import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime, type ConversationSnapshot, type PipalRuntime, type WorkspaceLocation } from '@pipal/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createDevelopmentTools, type DevelopmentConfig } from '../src/development-workspace.ts';
import { createProjectTools, type ProjectShellConfig } from '../src/project-shell.ts';
import { loadWorkspaceLocations } from '../src/workspace-locations.ts';

const execute = promisify(execFile);
const origin = 'http://localhost';
const token = 'workspace-settings-test';
const profile = { id: 'developer', name: 'Developer', instructions: 'Use the requested tool.', extensions: ['pipal.bash', 'pipal.coding'] };
const localSupported = ['linux', 'darwin'].includes(process.platform) && process.getuid?.() !== 0;
const localTest = it.skipIf(!localSupported);
let dataDir: string, runtime: PipalRuntime, app: ReturnType<typeof createApp>, cookie: string;
const calls = new Map<string, ReturnType<typeof fauxToolCall>>();

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'pipal-settings-')); });
afterEach(async () => {
  try { await runtime?.close(); }
  finally { calls.clear(); await rm(dataDir, { recursive: true, force: true }); }
});

function request(method: string, path: string, data?: unknown) {
  return app.request(origin + '/api/v1' + path, { method, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data) });
}

async function open(config: { developmentWorkspace?: DevelopmentConfig; projectShell?: ProjectShellConfig } = {}) {
  runtime = await createRuntime({ dataDir, mockResponse: ctx => {
    const prompt = contentText(ctx.messages.findLast(msg => msg.role === 'user')?.content ?? '');
    if (prompt === 'list tools') return fauxAssistantMessage(JSON.stringify(getCurrentTools(ctx.messages).map(tool => tool.name)));
    const call = calls.get(prompt);
    return call && ctx.messages.at(-1)?.role !== 'toolResult'
      ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Finished.');
  } }, () => loadWorkspaceLocations({ dataDir, enabledExtensions: profile.extensions, ...config }, [profile]));
  app = createApp({ runtime, dataDir, token, origin });
  cookie = '';
  const login = await request('POST', '/session', { token });
  expect(login.status).toBe(200);
  cookie = login.headers.get('set-cookie')!.split(';')[0];
}

async function save(enabled: WorkspaceLocation[], defaultLocation: WorkspaceLocation | null, revision = runtime.workspaceSettings!.revision) {
  return request('PUT', '/settings/workspace', { revision, enabled, defaultLocation });
}

async function until(id: string, predicate: (state: ConversationSnapshot) => boolean) {
  for await (const state of runtime.watch(id, AbortSignal.timeout(20_000))) if (predicate(state)) return state;
  throw new Error('Expected conversation state was never reached.');
}
const settled = (id: string) => until(id, state => state.status !== 'running');
function promptFor(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  const prompt = randomUUID();
  calls.set(prompt, fauxToolCall(name, args, { id: prompt }));
  return prompt;
}
async function start(id: string, name: string, args: Parameters<typeof fauxToolCall>[1]) {
  const prompt = promptFor(name, args);
  await runtime.submit(id, prompt, randomUUID());
  return prompt;
}
async function run(id: string, name: string, args: Parameters<typeof fauxToolCall>[1]) {
  const callId = await start(id, name, args);
  const state = await settled(id);
  const result = state.messages.find(msg => msg.role === 'tool' && msg.callId === callId);
  expect(result, result?.text ?? state.error).toMatchObject({ name, failed: false });
  return result!.text;
}
async function approval(id: string) {
  const state = await until(id, s => s.liveTools.some(tool => tool.approval));
  return state.liveTools.find(tool => tool.approval)!.approval!;
}

it.skipIf(process.platform === 'win32')('does not connect to a configured SSH machine on a fresh install before the owner enables it', async () => {
  const ssh_config = join(dataDir, 'ssh.conf');
  const connectionAttempt = join(dataDir, 'attempted');
  await writeFile(ssh_config, 'Host configured-build\n  ProxyCommand /usr/bin/touch ' + JSON.stringify(connectionAttempt) + '\n');
  await open({ developmentWorkspace: { host: 'configured-build', user: 'test', ssh_config, projects_root: '/tmp' } });
  expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null, revision: 0 });
  expect(await runtime.create({ profile: 'developer' })).toMatchObject({ location: 'none' });
  expect(existsSync(connectionAttempt)).toBe(false);
  expect((await save(['ssh'], 'ssh')).status).toBe(503);
  expect(existsSync(connectionAttempt)).toBe(true);
  expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null, revision: 0 });
});

localTest('enables local execution through Settings, revokes outstanding approvals and restores the pinned project after restart', async () => {
  await open();
  expect((await app.request(origin + '/api/v1/settings/workspace')).status).toBe(401);
  const fresh = await request('GET', '/settings/workspace');
  expect(fresh.status).toBe(200);
  expect(await fresh.json()).toMatchObject({ enabled: [], defaultLocation: null, locations: expect.arrayContaining([
    { id: 'local', account: userInfo().username, host: hostname(), directory: join(await realpath(dataDir), 'projects') }
  ]) });
  const off = await runtime.create({ profile: 'developer' });
  await runtime.submit(off.id, 'list tools', randomUUID());
  expect(JSON.parse((await settled(off.id)).messages.at(-1)!.text)).not.toContain('bash');

  const saved = await save(['local'], 'local');
  expect(saved.status).toBe(200);
  expect((await save([], null, 0)).status).toBe(409);
  const scratch = await runtime.create({ profile: 'developer' });
  expect(scratch).toMatchObject({ location: 'local', project: 'pipal-scratch' });
  const created = await request('POST', '/conversations', { profile: 'developer', location: 'local', project: 'Example App' });
  expect(created.status).toBe(201);
  const { id } = await created.json() as ConversationSnapshot;
  await start(id, 'bash', { command: 'printf hello > marker.txt' });
  const first = await approval(id);
  const file = join(dataDir, 'projects', 'Example App', 'marker.txt');
  expect(existsSync(file)).toBe(false);
  await runtime.approveWorkspace(id, first.taskId, true, first.park);
  expect((await settled(id)).messages.findLast(msg => msg.role === 'tool')).toMatchObject({ failed: false });
  expect(await readFile(file, 'utf8')).toBe('hello');

  await start(id, 'write', { path: 'marker.txt', content: 'stale' });
  const pending = await approval(id);
  expect((await save([], null)).status).toBe(200);
  const blocked = await settled(id);
  expect(blocked).toMatchObject({ location: 'local', project: 'Example App', workspaceUnavailable: true });
  expect(blocked.messages.some(msg => msg.role === 'tool' && msg.name === 'bash')).toBe(true);
  await expect(runtime.approveWorkspace(id, pending.taskId, true, pending.park)).rejects.toMatchObject({ status: 409 });
  expect((await request('POST', '/conversations', { profile: 'developer', location: 'local', project: 'Example App' })).status).toBe(409);
  await runtime.close();
  await open();
  expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null });
  expect((await save(['local'], 'local')).status).toBe(200);
  expect((await runtime.get(id)).workspaceUnavailable).toBeUndefined();
  expect(runtime.profiles[0].locations?.find(l => l.id === 'local')?.projects).toEqual(expect.arrayContaining(['pipal-scratch', 'Example App']));
  expect(await run(id, 'read', { path: 'marker.txt' })).toBe('hello');
  await runtime.submit(off.id, 'list tools', randomUUID());
  expect(JSON.parse((await settled(off.id)).messages.at(-1)!.text)).not.toContain('bash');
  await runtime.close();
  await open();
  expect(await runtime.create({ profile: 'developer' })).toMatchObject({ location: 'local', project: 'pipal-scratch' });
}, 60_000);

localTest('persists the YOLO default and applies it only when creating eligible chats', async () => {
  await open();
  const update = (defaultYolo: boolean) => request('PUT', '/settings/workspace', {
    revision: runtime.workspaceSettings!.revision, enabled: ['local'], defaultLocation: 'local', defaultYolo
  });
  const input = { profile: 'developer', requestId: randomUUID() };
  async function create(fields: Record<string, unknown>) {
    const response = await request('POST', '/conversations', fields);
    expect(response.status).toBe(201);
    return await response.json() as ConversationSnapshot;
  }

  expect(runtime.workspaceSettings?.defaultYolo).toBe(false);
  expect((await save(['local'], 'local')).status).toBe(200);
  const original = await create(input);
  expect(original.yolo).toBeUndefined();

  const enabled = await update(true);
  expect(enabled.status).toBe(200);
  expect(await enabled.json()).toMatchObject({ defaultYolo: true });
  expect((await save(['local'], 'local')).status).toBe(200);
  await runtime.close();
  await open();
  expect(runtime.workspaceSettings?.defaultYolo).toBe(true);
  expect(runtime.profiles[0].defaultYolo).toBe(true);
  const retried = await create(input);
  expect(retried.id).toBe(original.id);
  expect(retried.yolo).toBeUndefined();
  expect((await create({ profile: 'developer', location: 'none' })).yolo).toBeUndefined();
  expect((await create({ profile: 'developer', yolo: false })).yolo).toBeUndefined();
  const inherited = { ...input, requestId: randomUUID() };
  const auto = await create(inherited);
  expect(auto.yolo).toBe(true);

  expect((await update(false)).status).toBe(200);
  expect((await create({ profile: 'developer' })).yolo).toBeUndefined();
  expect(await create(inherited)).toMatchObject({ id: auto.id, yolo: true });
  expect((await request('POST', '/conversations', { ...inherited, yolo: false })).status).toBe(409);
});

localTest('refuses an unreachable SSH location without saving it or redirecting a chat to a replaced local directory', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ profile: 'developer', location: 'local', project: 'Example', yolo: true });
  const before = runtime.workspaceSettings!.revision;
  await runtime.close();
  const ssh_config = join(dataDir, 'ssh.conf');
  await writeFile(ssh_config, 'Host unreachable\n  ProxyCommand /usr/bin/false\n');
  await open({ developmentWorkspace: { host: 'unreachable', user: 'test', ssh_config, projects_root: '/tmp' } });
  const failed = await save(['local', 'ssh'], 'ssh');
  expect(failed.status).toBeGreaterThanOrEqual(400);
  expect(await failed.json()).toMatchObject({ error: expect.stringMatching(/ssh|connection|directory/i) });
  expect(runtime.workspaceSettings).toMatchObject({ enabled: ['local'], defaultLocation: 'local', revision: before });
  expect((await save([], null)).status).toBe(200);
  await rename(join(dataDir, 'projects', 'Example'), join(dataDir, 'projects', 'Original'));
  expect((await save(['local'], 'local')).status).toBe(200);
  await runtime.create({ profile: 'developer', location: 'local', project: 'Example' });
  expect(await runtime.get(chat.id)).toMatchObject({ location: 'local', project: 'Example', workspaceUnavailable: true });
}, 30_000);

localTest('keeps the project bound after a failed command and revokes it when the actual directory changes', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ profile: 'developer', project: 'Example', yolo: true });
  // Bash may report its own error with the same status and text as the project runner.
  await start(chat.id, 'bash', { command: 'echo "The development account or directory changed." >&2; exit 254' });
  const failed = await settled(chat.id);
  expect(failed.messages.findLast(msg => msg.role === 'tool')).toMatchObject({ failed: true });
  expect(failed.workspaceUnavailable).toBeUndefined();

  const observer = await runtime.create({ profile: 'developer', project: 'Example' });
  const updates = runtime.watch(observer.id, AbortSignal.timeout(5000));
  expect((await updates.next()).value).toMatchObject({ id: observer.id });
  const lostProject = (async () => {
    for await (const state of updates) if (state.workspaceUnavailable) return state;
  })();
  const project = join(dataDir, 'projects', 'Example');
  await rename(project, project + '-before');
  await start(chat.id, 'bash', { command: 'echo old' });
  expect(await settled(chat.id)).toMatchObject({ workspaceUnavailable: true });
  expect(await lostProject).toMatchObject({ id: observer.id, workspaceUnavailable: true });
  expect(await runtime.create({ profile: 'developer', project: 'Example' })).toMatchObject({ project: 'Example' });
  expect((await runtime.get(chat.id)).workspaceUnavailable).toBe(true);

  await rename(join(dataDir, 'projects'), join(dataDir, 'previous-projects'));
  await expect(runtime.create({ profile: 'developer', project: 'After' })).rejects.toMatchObject({ status: 503 });
  expect(runtime.workspaceSettings!.locations.find(item => item.id === 'local')?.error).toContain('projects directory changed');
  expect((await save(['local'], 'local')).status).toBe(200);
  expect(await runtime.create({ profile: 'developer', project: 'After' })).toMatchObject({ location: 'local' });
});

localTest('runs local project commands independently of the Pipal service build mode', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  try {
    await open();
    expect((await save(['local'], 'local')).status).toBe(200);
    const chat = await runtime.create({ profile: 'developer', yolo: true });
    const output = await run(chat.id, 'bash', {
      command: 'node -p \'process.env.NODE_ENV ?? "unset"\' && NODE_ENV=production node -p process.env.NODE_ENV'
    });
    expect(output).toContain('unset\nproduction');
    expect(process.env.NODE_ENV).toBe('production');
  } finally { vi.unstubAllEnvs(); }
});

localTest('disabling local execution terminates a running foreground process', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ profile: 'developer', yolo: true });
  await start(chat.id, 'bash', { command: 'echo pid=$$; exec sleep 60' });
  const live = await until(chat.id, s => s.liveTools.some(tool => /pid=\d+/.test(tool.output)));
  const pid = Number(live.liveTools.find(tool => /pid=\d+/.test(tool.output))!.output.match(/pid=(\d+)/)![1]);
  expect((await save([], null)).status).toBe(200);
  await settled(chat.id);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })), 5000);
}, 30_000);

// Requires a preloaded node:22-bookworm-slim image. Publish only to a random loopback port.
const dockerTest = it.skipIf(!localSupported || process.env.PIPAL_TEST_LOCAL_DOCKER !== '1');
dockerTest(
  'keeps a detached local Docker service alive through disable, restart and access from a new chat', async () => {
    const name = 'pipal-settings-' + randomUUID();
    await open();
    expect((await save(['local'], 'local')).status).toBe(200);
    const first = await runtime.create({ profile: 'developer', project: 'Service', yolo: true });
    try {
      const script = 'require("node:http").createServer((req,res)=>res.end("' + name + '")).listen(8080,"0.0.0.0")';
      await run(first.id, 'bash', { command: `docker run --rm -d --pull=never --name ${name} -p 127.0.0.1::8080 node:22-bookworm-slim node -e '${script}'` });
      const address = (await execute('docker', ['port', name, '8080/tcp'])).stdout.trim();
      expect(address).toMatch(/^127\.0\.0\.1:\d+$/);
      const probe = async () => expect(await (await fetch('http://' + address, { signal: AbortSignal.timeout(1500) })).text()).toBe(name);
      await vi.waitFor(probe, { interval: 150, timeout: 10_000 });
      expect((await save([], null)).status).toBe(200);
      await runtime.close();
      await open();
      await probe();
      expect((await save(['local'], 'local')).status).toBe(200);
      const second = await runtime.create({ profile: 'developer', project: 'Service', yolo: true });
      expect(await run(second.id, 'bash', { command: 'curl -fsS --max-time 5 http://' + address })).toContain(name);
    } finally {
      const { stdout } = await execute('docker', ['ps', '-aq', '--filter', 'name=^/' + name + '$']);
      if (stdout.trim()) await execute('docker', ['rm', '-f', name]);
    }
  }, 60_000);

dockerTest('preserves existing offline Docker chats through migration and a change of default', async () => {
  const volume = 'pipal-settings-' + randomUUID();
  await execute('docker', ['volume', 'create', volume]);
  try {
    const config = { projectShell: { image: 'node:22-bookworm-slim', volume } };
    const { scope, shell, coding } = await createProjectTools(config.projectShell);
    runtime = await createRuntime({ dataDir, profiles: [profile], extensions: [shell, coding],
      workspaceApproval: { scope, extensions: profile.extensions } });
    const old = await runtime.create({ profile: 'developer', yolo: true });
    await runtime.close();
    await open(config);
    expect(runtime.workspaceSettings).toMatchObject({ enabled: ['docker'], defaultLocation: 'docker' });
    expect((await save(['docker', 'local'], 'local')).status).toBe(200);
    expect(await runtime.get(old.id)).toMatchObject({ location: 'docker', yolo: true });
    expect(await run(old.id, 'bash', { command: 'pwd' })).toContain('/workspace');
  } finally { await execute('docker', ['volume', 'rm', volume]); }
}, 60_000);

// Provision an empty project root on the SSH test machine. Never open the configured project's files.
const sshConfig = process.env.PIPAL_TEST_DEVELOPMENT_CONFIG;
it.skipIf(!localSupported || !sshConfig)('pins chats and workers to identically named projects after changing the default to SSH', async () => {
  const config = (await loadConfig(sshConfig)).developmentWorkspace!;
  const ssh = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', ...(config.ssh_config ? ['-F', config.ssh_config] : []),
    '-l', config.user, '--', config.host];
  const directory = '/tmp/pipal-settings-' + randomUUID();
  await execute('ssh', [...ssh, 'mkdir -m 700 ' + directory]);
  try {
    const workingConfig = config.ssh_config ? 'Include ' + JSON.stringify(config.ssh_config) + '\n' : '';
    const ssh_config = join(dataDir, 'test-ssh.conf');
    await writeFile(ssh_config, workingConfig);
    const developmentWorkspace = { ...config, ssh_config, projects: undefined, projects_root: directory };
    const { shell, coding, scope, openProject, projects } = await createDevelopmentTools(developmentWorkspace);
    runtime = await createRuntime({ dataDir, profiles: [profile], extensions: [shell, coding],
      workspaceApproval: { scope, openProject, projects, extensions: profile.extensions } });
    const old = await runtime.create({ profile: 'developer', project: 'Same', yolo: true });
    await runtime.close();
    await open({ developmentWorkspace });
    expect(runtime.workspaceSettings).toMatchObject({ enabled: ['ssh'], defaultLocation: 'ssh' });
    expect(await runtime.get(old.id)).toMatchObject({ location: 'ssh', project: 'Same', yolo: true });
    expect((await save(['local', 'ssh'], 'local')).status).toBe(200);
    const local = await runtime.create({ profile: 'developer', project: 'Same', yolo: true });
    await run(local.id, 'write', { path: 'marker', content: 'local marker' });
    expect((await save(['local', 'ssh'], 'ssh')).status).toBe(200);
    const remote = await runtime.create({ profile: 'developer', project: 'Same', yolo: true });
    expect(remote.location).toBe('ssh');
    await run(remote.id, 'write', { path: 'marker', content: 'remote marker' });
    expect((await run(old.id, 'read', { path: 'marker' })).trim()).toBe('remote marker');
    const task = promptFor('read', { path: 'marker' });
    await run(local.id, 'start_worker', { profile: 'developer', task });
    const parent = await until(local.id, state => state.worker?.status === 'completed');
    const worker = await runtime.get(parent.worker!.conversationId);
    expect(worker).toMatchObject({ project: 'Same', location: 'local' });
    expect(worker.messages.find(msg => msg.name === 'read' && msg.role === 'tool')?.text.trim()).toBe('local marker');
    expect((await run(remote.id, 'read', { path: 'marker' })).trim()).toBe('remote marker');
    await writeFile(ssh_config, 'Host *\n  ProxyCommand /usr/bin/false\n' + workingConfig);
    await start(remote.id, 'read', { path: 'marker' });
    const outage = await settled(remote.id);
    expect(outage.messages.findLast(msg => msg.role === 'tool')).toMatchObject({ name: 'read', failed: true });
    expect(outage).toMatchObject({ location: 'ssh', workspaceUnavailable: true });
    expect((await run(local.id, 'read', { path: 'marker' })).trim()).toBe('local marker');
    await writeFile(ssh_config, workingConfig);
    expect((await save(['local', 'ssh'], 'ssh')).status).toBe(200);
    expect((await run(remote.id, 'read', { path: 'marker' })).trim()).toBe('remote marker');
    expect((await save(['ssh'], 'ssh')).status).toBe(200);
    expect(await runtime.get(local.id)).toMatchObject({ location: 'local', workspaceUnavailable: true });
    expect((await runtime.get(remote.id)).workspaceUnavailable).toBeUndefined();
  } finally {
    await execute('ssh', [...ssh, `rm -f -- ${directory}/Same/marker && rmdir -- ${directory}/Same; rmdir -- ${directory}`]);
  }
}, 120_000);
