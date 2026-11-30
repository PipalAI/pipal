import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createRuntime } from '@pipal/core';
import { loadProfiles } from '@pipal/core/profiles';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadIsolatedProject } from '../src/isolated-project.ts';
import { createProjectTools } from '../src/project-shell.ts';

const docker = vi.hoisted(() => vi.fn<(program: string, args: string[]) => Promise<{ stdout: string }>>());
const attach = vi.hoisted(() => vi.fn<(args: string[]) => ChildProcess>());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...actual,
    execFile: Object.assign(() => {}, { [promisify.custom]: docker }),
    spawn: (program: string, args: string[], options: SpawnOptions) => program === 'docker' ? attach(args) : actual.spawn(program, args, options)
  };
});

const projectShell = { image: 'test-image', volume: 'test-volume' };
const enabledExtensions = ['pipal.delegate', 'pipal.coding', 'pipal.bash'];
const profilesDir = fileURLToPath(new URL('../../../agents/', import.meta.url));
const engine = async (_program: string, [kind]: string[]) => ({
  stdout: kind === 'volume' ? JSON.stringify({ Name: projectShell.volume, Driver: 'local', Scope: 'local', Options: null, CreatedAt: '2026-11-27T00:00:00Z' })
    : kind === 'image' ? 'linux sha256:' + 'a'.repeat(64) : kind === 'info' ? '4' : ''
});
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pipal-isolated-project-'));
  docker.mockReset().mockImplementation(engine);
  // `docker start --attach --interactive` runs the created container's worker here, with `root` as /workspace.
  attach.mockReset().mockImplementation(args => {
    const create = docker.mock.calls.findLast(([, created]) => created[0] === 'create' && created[2] === args.at(-1))![1];
    return spawn(process.execPath, create.slice(create.indexOf('node') + 1), { cwd: root });
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it('installs the enabled Docker tools behind the approval gate, which exempts read', async () => {
  const profiles = await loadProfiles(profilesDir, enabledExtensions);
  const project = await loadIsolatedProject({ enabledExtensions, projectShell }, profiles);
  expect(project.profiles).toBe(profiles);
  expect(project.extensions.map(extension => extension.name)).toEqual(['pipal.bash', 'pipal.coding']);
  expect(project.workspaceApproval).toEqual({ scope: expect.stringMatching(/^[a-f0-9]{64}$/), extensions: ['pipal.bash', 'pipal.coding'] });
  const shellOnly = await loadIsolatedProject({ enabledExtensions: ['pipal.bash'], projectShell }, profiles);
  expect(shellOnly.workspaceApproval?.extensions).toEqual(['pipal.bash']);

  await writeFile(join(root, 'notes.txt'), 'hello\n');
  const shell = vi.spyOn(NodeExecutionEnv.prototype, 'exec').mockResolvedValue({ ok: true, value: { exitCode: 0 } });
  const calls = [
    fauxToolCall('read', { path: 'notes.txt' }),
    fauxToolCall('bash', { command: 'npm test' }),
    fauxToolCall('edit', { path: 'notes.txt', edits: [{ oldText: 'hello', newText: 'bye' }] }),
    fauxToolCall('write', { path: 'notes.txt', content: 'bye\n' })
  ];
  const runtime = await createRuntime({
    dataDir: join(root, '.data'), ...project,
    mockResponse: ctx => {
      const call = calls[ctx.messages.filter(message => message.role === 'toolResult').length];
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  });
  try {
    const { id } = await runtime.create({ profile: 'developer' });
    docker.mockClear();
    await runtime.submit(id, 'Change the notes.', 'approval-gate');
    const asked: string[] = [];
    const decided = new Set<string>();
    for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
      for (const tool of view.liveTools) {
        if (!tool.approval || decided.has(tool.approval.taskId)) continue;
        decided.add(tool.approval.taskId);
        asked.push(tool.name);
        await runtime.approveWorkspace(id, tool.approval.taskId, false, tool.approval.park);
      }
      if (view.status === 'running') continue;
      const results = view.messages.filter(message => message.role === 'tool');
      expect(asked).toEqual(['bash', 'edit', 'write']);
      expect(results.map(({ name, failed }) => [name, failed]), results.map(result => result.text).join('\n'))
        .toEqual([['read', false], ['bash', true], ['edit', true], ['write', true]]);
      expect(results[0].text).toContain('hello');
      expect(results.slice(1).every(result => result.text.includes('denied'))).toBe(true);
      // Only the ungated read reached Docker. The denied calls never created or started a container.
      expect(docker.mock.calls.filter(([, args]) => args[0] === 'create')).toHaveLength(1);
      expect(attach).toHaveBeenCalledTimes(1);
      expect(shell).not.toHaveBeenCalled();
      return;
    }
    throw new Error('The project run did not finish.');
  } finally { await runtime.close(); }
});

it('starts all Docker probes together and reports the engine failure first', async () => {
  const probes = new Map<string, PromiseWithResolvers<{ stdout: string }>>();
  docker.mockImplementation((_program, [kind]) => {
    const pending = Promise.withResolvers<{ stdout: string }>();
    probes.set(kind, pending);
    return pending.promise;
  });
  const startup = createProjectTools(projectShell);
  expect([...probes.keys()]).toEqual(['info', 'volume', 'image']);
  const rejected = expect(startup).rejects.toThrow(/^Could not reach the Docker engine: info failed$/);
  for (const kind of ['image', 'volume', 'info']) {
    probes.get(kind)!.reject(Object.assign(new Error(), { code: 1, stderr: kind + ' failed' }));
  }
  await rejected;
});

it.each([
  ['the engine is not running', undefined, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'],
  ['the volume is missing', 'volume', 'Error response from daemon: get test-volume: no such volume'],
  ['the image is missing', 'image', 'Error response from daemon: No such image: test-image']
])('starts without the Docker tools when %s and logs the cause', async (_case, failing, stderr) => {
  docker.mockImplementation(async (program, args) => {
    if (failing && args[0] !== failing) return engine(program, args);
    throw Object.assign(new Error(`Command failed: docker ${args.join(' ')}\n${stderr}\n`), { code: 1, killed: false, stdout: '', stderr: stderr + '\n' });
  });
  const cause = await createProjectTools(projectShell).then(() => '', (error: Error) => error.message);
  expect(cause).toContain(stderr);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const profiles = await loadProfiles(profilesDir, enabledExtensions);
  const project = await loadIsolatedProject({ enabledExtensions, projectShell }, profiles);
  expect(warn.mock.calls).toEqual([[`Disabled pipal.coding and pipal.bash until Pipal restarts: ${cause}`]]);
  expect(project).toEqual({
    profiles: profiles.map(profile => ({ ...profile, extensions: profile.extensions.filter(name => !['pipal.coding', 'pipal.bash'].includes(name)) })),
    extensions: []
  });
  // The runtime still starts, with no project grant to approve or to opt into with YOLO.
  const runtime = await createRuntime({ dataDir: join(root, '.data'), ...project });
  try {
    expect(runtime.profiles.find(profile => profile.id === 'developer')).not.toHaveProperty('workspace');
    await expect(runtime.create({ profile: 'developer', yolo: true })).rejects.toMatchObject({ status: 400 });
  } finally { await runtime.close(); }
});

it('keeps a request from before a restart without Docker visible and decidable', async () => {
  const profiles = await loadProfiles(profilesDir, enabledExtensions);
  const options = {
    dataDir: join(root, '.data'),
    mockResponse: (ctx: { messages: { role: string }[] }) => ctx.messages.some(message => message.role === 'toolResult')
      ? fauxAssistantMessage('Done.') : fauxAssistantMessage(fauxToolCall('bash', { command: 'npm test' }), { stopReason: 'toolUse' })
  };
  const before = await createRuntime({ ...options, ...await loadIsolatedProject({ enabledExtensions, projectShell }, profiles) });
  let id: string;
  try {
    ({ id } = await before.create({ profile: 'developer' }));
    await before.submit(id, 'Run the tests.', 'restart');
    for await (const view of before.watch(id, AbortSignal.timeout(5000))) if (view.liveTools.some(tool => tool.approval)) break;
  } finally { await before.close(); }

  docker.mockRejectedValue(Object.assign(new Error('Command failed: docker info'), { code: 1, stderr: 'Cannot connect to the Docker daemon.\n' }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const after = await createRuntime({ ...options, ...await loadIsolatedProject({ enabledExtensions, projectShell }, profiles) });
  try {
    const [waiting] = (await after.get(id)).liveTools;
    expect(waiting).toMatchObject({ name: 'bash', status: 'sleeping', approval: { stale: true } });
    await after.approveWorkspace(id, waiting.approval!.taskId, false, waiting.approval!.park);
    for await (const view of after.watch(id, AbortSignal.timeout(5000))) {
      if (view.status === 'running') continue;
      expect(view.messages.filter(message => message.role === 'tool').map(({ name, failed }) => [name, failed])).toEqual([['bash', true]]);
      expect(docker.mock.calls.some(([, args]) => args[0] === 'create')).toBe(false);
      return;
    }
    throw new Error('The stale request was not settled.');
  } finally { await after.close(); }
});

it('rejects a profile with both project readers and leaves Docker alone without project tools', async () => {
  const both = { id: 'custom', name: 'Custom', model: 'faux/faux-1', instructions: '', extensions: ['pipal.project-read', 'pipal.coding'] };
  await expect(loadIsolatedProject({ enabledExtensions: [...enabledExtensions, 'pipal.project-read'], projectShell }, [both]))
    .rejects.toThrow('A profile must choose either the isolated project reader or the host project reader.');
  const profiles = await loadProfiles(profilesDir, ['pipal.delegate']);
  expect(await loadIsolatedProject({ enabledExtensions: ['pipal.delegate'] }, profiles)).toEqual({ profiles, extensions: [] });
  expect(docker).not.toHaveBeenCalled();
});
