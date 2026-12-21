import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ConversationSnapshot, PipalRuntime, WorkspaceLocation } from '@pipal/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { workspaceTools, type WorkspaceConfig } from './fixtures/workspace.ts';

const execute = promisify(execFile);
const origin = 'http://localhost';
const token = 'workspace-settings-test';
const localSupported = ['linux', 'darwin'].includes(process.platform) && process.getuid?.() !== 0;
const localTest = it.skipIf(!localSupported);
let dataDir: string, runtime: PipalRuntime, app: ReturnType<typeof createApp>, cookie: string;
const { open: openWorkspace, until, settled, promptFor, start, run, approval, toolNames, checkCommands } = workspaceTools();

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'pipal-settings-')); });
afterEach(async () => {
  try { await runtime?.close(); }
  finally { await rm(dataDir, { recursive: true, force: true }); }
});

function request(method: string, path: string, data?: unknown) {
  return app.request(origin + '/api/v1' + path, { method, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data) });
}

async function open(config?: WorkspaceConfig) {
  runtime = await openWorkspace(dataDir, config);
  app = createApp({ runtime, dataDir, token, origin });
  cookie = '';
  const login = await request('POST', '/session', { token });
  expect(login.status).toBe(200);
  cookie = login.headers.get('set-cookie')!.split(';')[0];
}

async function save(enabled: WorkspaceLocation[], defaultLocation: WorkspaceLocation | null, revision = runtime.workspaceSettings!.revision) {
  return request('PUT', '/settings/workspace', { revision, enabled, defaultLocation });
}

function waitForJob(chat: string, id: string, expected: { state: string; exitCode?: number; outputTail?: string }) {
  return vi.waitFor(async () => {
    const job = JSON.parse(await run(chat, 'background_jobs', { id }));
    expect(job).toMatchObject({ id, ...expected });
    return job;
  }, { timeout: 5000, interval: 200 });
}

it.skipIf(process.platform === 'win32')('does not connect to a configured SSH machine on a fresh install before the owner enables it', async () => {
  const ssh_config = join(dataDir, 'ssh.conf');
  const connectionAttempt = join(dataDir, 'attempted');
  await writeFile(ssh_config, 'Host configured-build\n  ProxyCommand /usr/bin/touch ' + JSON.stringify(connectionAttempt) + '\n');
  await open({ developmentWorkspace: { host: 'configured-build', user: 'test', ssh_config, projects_root: '/tmp' } });
  expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null, revision: 0 });
  expect(await runtime.create({})).toMatchObject({ location: 'none' });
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
  const off = await runtime.create({});
  expect(await toolNames(off.id)).not.toContain('bash');

  const saved = await save(['local'], 'local');
  expect(saved.status).toBe(200);
  expect((await save([], null, 0)).status).toBe(409);
  const scratch = await runtime.create({});
  expect(scratch).toMatchObject({ location: 'local', project: 'pipal-scratch' });
  const created = await request('POST', '/conversations', { location: 'local', project: 'Example App' });
  expect(created.status).toBe(201);
  const { id } = await created.json() as ConversationSnapshot;
  await start(id, 'bash', { command: 'printf hello > marker.txt' });
  const first = await approval(id);
  expect(first).toMatchObject({ location: 'local', workspaceName: 'This machine · Example App' });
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
  expect((await request('POST', '/conversations', { location: 'local', project: 'Example App' })).status).toBe(409);
  await runtime.close();
  await open();
  expect(runtime.workspaceSettings).toMatchObject({ enabled: [], defaultLocation: null });
  expect((await save(['local'], 'local')).status).toBe(200);
  expect((await runtime.get(id)).workspaceUnavailable).toBeUndefined();
  expect(runtime.agent.locations?.find(l => l.id === 'local')?.projects).toEqual(expect.arrayContaining(['pipal-scratch', 'Example App']));
  expect(await run(id, 'read', { path: 'marker.txt' })).toBe('hello');
  expect(await toolNames(off.id)).not.toContain('bash');
  await runtime.close();
  await open();
  expect(await runtime.create({})).toMatchObject({ location: 'local', project: 'pipal-scratch' });
}, 60_000);

localTest('persists the YOLO default and applies it only when creating eligible chats', async () => {
  await open();
  const update = (defaultYolo: boolean) => request('PUT', '/settings/workspace', {
    revision: runtime.workspaceSettings!.revision, enabled: ['local'], defaultLocation: 'local', defaultYolo
  });
  const input = { requestId: randomUUID() };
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
  expect(runtime.agent.defaultYolo).toBe(true);
  const retried = await create(input);
  expect(retried.id).toBe(original.id);
  expect(retried.yolo).toBeUndefined();
  expect((await create({ location: 'none' })).yolo).toBeUndefined();
  expect((await create({ yolo: false })).yolo).toBeUndefined();
  const inherited = { ...input, requestId: randomUUID() };
  const auto = await create(inherited);
  expect(auto.yolo).toBe(true);

  expect((await update(false)).status).toBe(200);
  expect((await create({})).yolo).toBeUndefined();
  expect(await create(inherited)).toMatchObject({ id: auto.id, yolo: true });
  expect((await request('POST', '/conversations', { ...inherited, yolo: false })).status).toBe(409);
});

localTest('refuses an unreachable SSH location without saving it or redirecting a chat to a replaced local directory', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ location: 'local', project: 'Example', yolo: true });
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
  await runtime.create({ location: 'local', project: 'Example' });
  expect(await runtime.get(chat.id)).toMatchObject({ location: 'local', project: 'Example', workspaceUnavailable: true });
}, 30_000);

localTest('keeps the local project bound after failure and stop, and revokes it when the directory changes', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ project: 'Example', yolo: true });
  const project = join(dataDir, 'projects', 'Example');
  await writeFile(join(project, 'marker'), 'local marker');
  await checkCommands(chat, 'local marker');

  const observer = await runtime.create({ project: 'Example' });
  const updates = runtime.watch(observer.id, AbortSignal.timeout(5000));
  expect((await updates.next()).value).toMatchObject({ id: observer.id });
  const lostProject = (async () => {
    for await (const state of updates) if (state.workspaceUnavailable) return state;
  })();
  await rename(project, project + '-before');
  await start(chat.id, 'bash', { command: 'echo old' });
  expect(await settled(chat.id)).toMatchObject({ workspaceUnavailable: true });
  expect(await lostProject).toMatchObject({ id: observer.id, workspaceUnavailable: true });
  expect(await runtime.create({ project: 'Example' })).toMatchObject({ project: 'Example' });
  expect((await runtime.get(chat.id)).workspaceUnavailable).toBe(true);

  await rename(join(dataDir, 'projects'), join(dataDir, 'previous-projects'));
  await expect(runtime.create({ project: 'After' })).rejects.toMatchObject({ status: 503 });
  expect(runtime.workspaceSettings!.locations.find(item => item.id === 'local')?.error).toContain('projects directory changed');
  expect((await save(['local'], 'local')).status).toBe(200);
  expect(await runtime.create({ project: 'After' })).toMatchObject({ location: 'local' });
}, 30_000);

localTest('runs local project commands independently of the Pipal service build mode', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  try {
    await open();
    expect((await save(['local'], 'local')).status).toBe(200);
    const chat = await runtime.create({ yolo: true });
    const output = await run(chat.id, 'bash', {
      command: 'node -p \'process.env.NODE_ENV ?? "unset"\' && NODE_ENV=production node -p process.env.NODE_ENV'
    });
    expect(output).toContain('unset\nproduction');
    expect(process.env.NODE_ENV).toBe('production');
  } finally { vi.unstubAllEnvs(); }
});

localTest('passes only project settings to local foreground and background commands', async () => {
  const shared = { HOME: dataDir, LANG: 'C', XDG_RUNTIME_DIR: dataDir, DOCKER_HOST: 'unix://' + join(dataDir, 'docker.sock') };
  const privateNames = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'PIPAL_TELEGRAM_BOT_TOKEN', 'SSH_AUTH_SOCK', 'CUSTOM_CONNECTOR_VALUE'];
  try {
    for (const [name, value] of Object.entries(shared)) vi.stubEnv(name, value);
    for (const name of privateNames) vi.stubEnv(name, 'service-only');
    await open();
    expect((await save(['local'], 'local')).status).toBe(200);
    const chat = await runtime.create({ yolo: true });
    // Only inspect the fixture variables. Running node by name also exercises PATH.
    const keys = JSON.stringify([...Object.keys(shared), ...privateNames]);
    const command = `node -p 'JSON.stringify(process.env, ${keys})'`;
    expect(await run(chat.id, 'bash', { command })).toContain(JSON.stringify(shared));
    const { id } = JSON.parse(await run(chat.id, 'bash_background', { command }));
    const job = await waitForJob(chat.id, id, { state: 'exited', exitCode: 0 });
    expect(JSON.parse(job.outputTail)).toEqual(shared);
    for (const name of privateNames) expect(process.env[name]).toBe('service-only');
  } finally { vi.unstubAllEnvs(); }
}, 30_000);

localTest('disabling local execution terminates a running foreground process', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const chat = await runtime.create({ yolo: true });
  await start(chat.id, 'bash', { command: 'echo pid=$$; exec sleep 60' });
  const live = await until(chat.id, s => s.liveTools.some(tool => /pid=\d+/.test(tool.output)));
  const pid = Number(live.liveTools.find(tool => /pid=\d+/.test(tool.output))!.output.match(/pid=(\d+)/)![1]);
  expect((await save([], null)).status).toBe(200);
  await settled(chat.id);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })), 5000);
}, 30_000);

localTest('approves and starts a local job, then inspects and stops it from another chat after restart', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const project = 'Background build';
  const first = await runtime.create({ project });
  const marker = join(dataDir, 'projects', project, 'started');
  await start(first.id, 'bash_background', {
    command: 'printf started > started; printf "building\\n"; exec sleep 45', description: 'Build the project', timeout: 45
  });
  const launch = await approval(first.id);
  expect(launch).toMatchObject({ location: 'local', workspaceName: 'This machine · Background build' });
  expect(existsSync(marker)).toBe(false);
  await runtime.approveWorkspace(first.id, launch.taskId, true, launch.park);
  const started = (await settled(first.id)).messages.findLast(msg => msg.role === 'tool');
  expect(started).toMatchObject({ name: 'bash_background', failed: false });
  const { id } = JSON.parse(started!.text) as { id: string };
  await runtime.close();

  await open();
  const second = await runtime.create({ project });
  const listed = JSON.parse(await run(second.id, 'background_jobs', {}));
  expect(listed.jobs).toEqual([expect.objectContaining({ id, description: 'Build the project' })]);
  await waitForJob(second.id, id, { state: 'running', outputTail: 'building\n' });

  const other = await runtime.create({ project: 'Another project' });
  expect(JSON.parse(await run(other.id, 'background_jobs', {}))).toEqual({ jobs: [] });
  expect(await run(other.id, 'background_jobs', { id }, { failed: true })).toContain('No such background job in this project');

  await start(second.id, 'stop_background_job', { id });
  const stop = await approval(second.id);
  await runtime.approveWorkspace(second.id, stop.taskId, true, stop.park);
  const result = (await settled(second.id)).messages.findLast(msg => msg.role === 'tool')!;
  expect(result.failed).toBe(false);
  const reply = JSON.parse(result.text);
  expect(reply).toMatchObject(reply.stopRequested
    ? { id, final: false, verify: 'background_jobs' } : { id, state: 'stopped' });
  await waitForJob(second.id, id, { state: 'stopped', outputTail: 'building\n' });
}, 30_000);

localTest('preserves the exit code and bounded tail of local jobs and enforces their lifetime', async () => {
  await open();
  expect((await save(['local'], 'local')).status).toBe(200);
  const { id: chat } = await runtime.create({ yolo: true });
  const finished = JSON.parse(await run(chat, 'bash_background', {
    command: 'printf "first line\\n%17000s\\nlast line\\n" x; exit 7'
  }));
  const status = await waitForJob(chat, finished.id, { state: 'exited', exitCode: 7 });
  expect(status).toMatchObject({ outcome: 'failed', outputTruncated: true });
  expect(status.outputTail).toContain('last line\n');
  expect(status.outputTail).not.toContain('first line');
  expect(Buffer.byteLength(status.outputTail)).toBe(16 * 1024);

  const stop = JSON.parse(await run(chat, 'stop_background_job', { id: finished.id }));
  expect(stop).toMatchObject({ state: 'exited', exitCode: 7, outcome: 'failed' });
  expect(stop).not.toHaveProperty('outputTail');

  const success = JSON.parse(await run(chat, 'bash_background', { command: 'printf "%16384s" x' }));
  const exact = await waitForJob(chat, success.id, { state: 'exited', exitCode: 0 });
  expect(exact.outcome).toBe('succeeded');
  expect(exact.outputTruncated).toBeUndefined();
  const { jobs } = JSON.parse(await run(chat, 'background_jobs', {}));
  expect(jobs).toMatchObject([{ id: success.id, outcome: 'succeeded' }, { id: finished.id, outcome: 'failed' }]);
  expect(jobs[0]).not.toHaveProperty('outputTail');

  const expired = JSON.parse(await run(chat, 'bash_background', { command: 'exec sleep 30', timeout: 1 }));
  await waitForJob(chat, expired.id, { state: 'timed-out' });
}, 30_000);

// Requires a preloaded node:22-bookworm-slim image. Publish only to a random loopback port.
const dockerTest = it.skipIf(!localSupported || process.env.PIPAL_TEST_LOCAL_DOCKER !== '1');
dockerTest(
  'keeps a detached local Docker service alive through disable, restart and access from a new chat', async () => {
    const name = 'pipal-settings-' + randomUUID();
    await open();
    expect((await save(['local'], 'local')).status).toBe(200);
    const first = await runtime.create({ project: 'Service', yolo: true });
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
      const second = await runtime.create({ project: 'Service', yolo: true });
      expect(await run(second.id, 'bash', { command: 'curl -fsS --max-time 5 http://' + address })).toContain(name);
    } finally {
      const { stdout } = await execute('docker', ['ps', '-aq', '--filter', 'name=^/' + name + '$']);
      if (stdout.trim()) await execute('docker', ['rm', '-f', name]);
    }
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
    await open({ developmentWorkspace });
    expect((await save(['ssh'], 'ssh')).status).toBe(200);
    const old = await runtime.create({ project: 'Same', yolo: true });
    expect((await save(['local', 'ssh'], 'local')).status).toBe(200);
    const local = await runtime.create({ project: 'Same', yolo: true });
    await run(local.id, 'write', { path: 'marker', content: 'local marker' });
    expect((await save(['local', 'ssh'], 'ssh')).status).toBe(200);
    const remote = await runtime.create({ project: 'Same', yolo: true });
    expect(remote.location).toBe('ssh');
    await run(remote.id, 'write', { path: 'marker', content: 'remote marker' });
    await checkCommands(remote, 'remote marker');
    expect((await run(old.id, 'read', { path: 'marker' })).trim()).toBe('remote marker');
    const task = promptFor('read', { path: 'marker' });
    await run(local.id, 'delegate', { task });
    const parent = await until(local.id, state => state.delegations?.some(task => task.status === 'completed') === true);
    const worker = await runtime.get(parent.delegations![0].conversationId);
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

localTest('switches an existing chat through the API and confines file tools to the selected project', async () => {
  await open();
  const { id } = await runtime.create({ location: 'none' });
  const path = '/conversations/' + id;
  const change = (data: unknown) => request('PATCH', path, data);
  expect((await change({ location: 'local' })).status).toBe(409);
  expect((await save(['local'], 'local')).status).toBe(200);
  expect((await change({ location: 'local', workspaceRevision: -1 })).status).toBe(400);
  const first = await change({ location: 'local', project: 'First', workspaceRevision: 0 });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ location: 'local', project: 'First', workspaceRevision: 1 });
  await start(id, 'write', { path: 'example.txt', content: 'original' });
  const pending = await approval(id);
  expect((await change({ location: 'none' })).status).toBe(409);
  await runtime.approveWorkspace(id, pending.taskId, true, pending.park);
  await settled(id);
  expect((await change({ location: 'none', workspaceRevision: 1 })).status).toBe(200);
  expect((await request('POST', path + '/messages', { text: 'list tools', requestId: randomUUID(), workspaceRevision: 1 })).status).toBe(409);
  expect(await toolNames(id)).not.toContain('read');
  expect((await change({ location: 'local', project: 'Second', workspaceRevision: 2 })).status).toBe(200);
  expect(existsSync(join(dataDir, 'projects', 'Second', 'example.txt'))).toBe(false);
  await run(id, 'read', { path: 'example.txt' }, { failed: true });
  expect((await change({ location: 'none' })).status).toBe(200);
  expect((await change({ location: 'local', project: 'First' })).status).toBe(200);
  expect(await run(id, 'read', { path: 'example.txt' })).toBe('original');
  expect(runtime.workspaceSettings?.defaultLocation).toBe('local');
}, 30_000);
