import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecutionError } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createRuntime } from '@pipal/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { manualClock } from '../../../tests/manual-clock.ts';
import { loadWorkspaceLocations } from '../src/workspace-locations.ts';
import { createProjectTools } from '../src/project-shell.ts';
import { publicWebExtension } from '../src/public-web.ts';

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
const engine = async (_program: string, [kind, ...args]: string[]) => {
  if (kind === 'inspect') {
    const create = docker.mock.calls.find(([, command]) => command[0] === 'create' && command[2] === args.at(-1))![1];
    return { stdout: create[create.indexOf('--mount') + 1].split('volume-subpath=')[1] };
  }
  return { stdout: kind === 'volume' ? JSON.stringify({ Name: args.at(-1), Driver: 'local', Scope: 'local', Options: null, CreatedAt: '2026-11-27T00:00:00Z' })
    : kind === 'image' ? 'linux sha256:' + 'a'.repeat(64) : kind === 'info' ? '4' : '' };
};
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
  const project = await loadWorkspaceLocations({ dataDir: root, enabledExtensions, projectShell: { ...projectShell, allow_git_clone: true } });
  expect(project.workspaceApproval.locations.settings()).toMatchObject({ enabled: [], defaultLocation: null });
  expect(docker).not.toHaveBeenCalled();
  await project.workspaceApproval.locations.save({ enabled: ['docker'], defaultLocation: 'docker', revision: 0 });
  expect(project.extensions.map(extension => extension.name)).toEqual(['pipal.bash', 'pipal.coding']);
  expect(project.workspaceApproval.locations.binding('docker')).toMatchObject({ scope: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const shellOnly = await loadWorkspaceLocations({ dataDir: root, enabledExtensions: ['pipal.bash'], projectShell });
  expect(shellOnly.workspaceApproval?.extensions).toEqual(['pipal.bash']);

  await writeFile(join(root, 'notes.txt'), 'hello\n');
  const shell = vi.spyOn(NodeExecutionEnv.prototype, 'exec').mockResolvedValue({ ok: true, value: { exitCode: 0 } });
  const calls = [
    fauxToolCall('read', { path: 'notes.txt' }),
    fauxToolCall('bash', { command: 'npm test' }),
    fauxToolCall('edit', { path: 'notes.txt', edits: [{ oldText: 'hello', newText: 'bye' }] }),
    fauxToolCall('write', { path: 'notes.txt', content: 'bye\n' }),
    fauxToolCall('git_clone', { url: 'https://code.example/repo.git', directory: 'denied' }),
    fauxToolCall('git_clone', { url: 'https://code.example/repo.git', directory: 'requested' })
  ];
  const runtime = await createRuntime({
    dataDir: join(root, '.data'), ...project,
    mockResponse: ctx => {
      const call = calls[ctx.messages.filter(message => message.role === 'toolResult').length];
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  });
  try {
    const { id } = await runtime.create({});
    docker.mockClear();
    await runtime.submit(id, 'Change the notes.', 'approval-gate');
    const asked: string[] = [];
    const decided = new Set<string>();
    for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
      for (const tool of view.liveTools) {
        if (!tool.approval || decided.has(tool.approval.taskId)) continue;
        decided.add(tool.approval.taskId);
        asked.push(tool.name);
        const approve = tool.name === 'git_clone' && JSON.parse(tool.approval.arguments).directory === 'requested';
        if (approve) {
          // The ungated read is the only call that reached Docker before this approval.
          expect(docker.mock.calls.filter(([, args]) => args[0] === 'create')).toHaveLength(1);
          expect(shell).not.toHaveBeenCalled();
        }
        await runtime.approveWorkspace(id, tool.approval.taskId, approve, tool.approval.park);
      }
      if (view.status === 'running') continue;
      const results = view.messages.filter(message => message.role === 'tool');
      expect(asked).toEqual(['bash', 'edit', 'write', 'git_clone', 'git_clone']);
      expect(results.map(({ name, failed }) => [name, failed]), results.map(result => result.text).join('\n'))
        .toEqual([['read', false], ['bash', true], ['edit', true], ['write', true], ['git_clone', true], ['git_clone', false]]);
      expect(results[0].text).toContain('hello');
      expect(results.slice(1, -1).every(result => result.text.includes('denied'))).toBe(true);
      expect(results.at(-1)?.text).toContain('Cloned into /workspace/requested');
      expect(shell).toHaveBeenCalledTimes(1);
      return;
    }
    throw new Error('The project run did not finish.');
  } finally { await runtime.close(); }
});

it('searches and reads public documentation in an offline Docker chat without starting a container', async () => {
  const enabled = [...enabledExtensions, 'pipal.public-web'];
  const project = await loadWorkspaceLocations({ dataDir: root, enabledExtensions: enabled, projectShell });
  await project.workspaceApproval.locations.save({ enabled: ['docker'], defaultLocation: 'docker', revision: 0 });
  const url = 'https://nodejs.org/api/fs.html';
  const reply = {
    jsonrpc: '2.0', id: 1, result: { content: [{
      type: 'text', text: `Title: File system | Node.js\nURL: ${url}\nPublished: N/A\nAuthor: N/A\nHighlights:\nFile system API reference`
    }] }
  };
  const transport = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(`event: message\ndata: ${JSON.stringify(reply)}\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' }
    }))
    .mockResolvedValueOnce(new Response(`Title: File system | Node.js\n\nURL Source: ${url}\n\nMarkdown Content:\n# File system API reference`));
  const runtime = await createRuntime({
    dataDir: join(root, '.data'), ...project, extensions: [...project.extensions, publicWebExtension],
    mockResponse: ctx => {
      const lastTool = ctx.messages.findLast(message => message.role === 'toolResult');
      if (lastTool?.toolName === 'read_url') return fauxAssistantMessage('Done.');
      const call = lastTool ? fauxToolCall('read_url', { url })
        : fauxToolCall('search_public_web', { query: 'Node.js file system documentation' });
      return fauxAssistantMessage(call, { stopReason: 'toolUse' });
    }
  });
  try {
    const { id } = await runtime.create({ location: 'docker' });
    docker.mockClear();
    await runtime.submit(id, 'Find and read the Node.js file system reference.', 'public-documentation');
    for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
      if (view.status === 'running') continue;
      expect(view.location).toBe('docker');
      expect(view.messages.filter(message => message.role === 'tool')).toMatchObject([
        { name: 'search_public_web', failed: false, text: expect.stringContaining(url) },
        { name: 'read_url', failed: false, text: expect.stringContaining('# File system API reference') }
      ]);
      expect(transport.mock.calls.map(([endpoint]) => String(endpoint))).toEqual([
        'https://mcp.exa.ai/mcp', 'https://r.jina.ai/' + url
      ]);
      expect(docker).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      return;
    }
    throw new Error('The public documentation lookup did not finish.');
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
  const dataDir = join(root, '.data');
  await (await createRuntime({ dataDir })).close();
  await writeFile(join(dataDir, 'workspace-settings.json'), JSON.stringify({ enabled: ['docker'], defaultLocation: 'docker', revision: 1 }));
  const project = await loadWorkspaceLocations({ dataDir, enabledExtensions, projectShell });
  expect(warn.mock.calls).toEqual([[`Workspace docker unavailable: ${cause}`]]);
  const locations = project.workspaceApproval.locations;
  expect(locations.binding('docker')).toBeUndefined();
  expect(locations.settings()).toMatchObject({ defaultLocation: 'docker', enabled: ['docker'],
    locations: expect.arrayContaining([{ id: 'docker', directory: '/workspace', error: cause }]) });
  const runtime = await createRuntime({ dataDir, ...project });
  try {
    expect(runtime.agent).not.toHaveProperty('workspace');
    await expect(runtime.create({ yolo: true })).rejects.toMatchObject({ status: 409 });
    docker.mockImplementation(engine);
    await locations.save({ ...locations.settings() });
    expect(locations.binding('docker')).toBeDefined();
  } finally { await runtime.close(); }
});

it.each([
  ['volume removed', 'volume', 'Error response from daemon: get test-volume: no such volume', /no such volume/],
  ['volume replaced', 'volume', { CreatedAt: '2026-12-01T00:00:00Z' }, /project volume changed/],
  ['volume replaced with a host bind', 'volume', { Options: { type: 'none', o: 'bind', device: '/tmp/example' } }, /without driver options/],
  ['pinned image removed', 'create', 'Error response from daemon: No such image: sha256:' + 'a'.repeat(64), /project image changed or was removed/]
] as const)('marks Docker unavailable after %s and probes again on an unchanged save', async (_case, failing, response, cause) => {
  const project = await loadWorkspaceLocations({ dataDir: root, enabledExtensions, projectShell });
  const locations = project.workspaceApproval.locations;
  await locations.save({ enabled: ['docker'], defaultLocation: 'docker', revision: 0 });
  const original = locations.binding('docker');
  const changed = vi.fn();
  const unsubscribe = locations.subscribe!(changed);
  const shell = vi.spyOn(NodeExecutionEnv.prototype, 'exec').mockResolvedValue({ ok: true, value: { exitCode: 0 } });
  const runtime = await createRuntime({
    dataDir: join(root, '.data'), ...project,
    mockResponse: ctx => ctx.messages.some(message => message.role === 'toolResult') ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'true' }), { stopReason: 'toolUse' })
  });
  try {
    const { id } = await runtime.create({ yolo: true });
    const observer = await runtime.create({});
    docker.mockImplementation(async (program, args) => {
      const reply = await engine(program, args);
      if (args[0] !== failing) return reply;
      if (typeof response === 'string') throw Object.assign(new Error('Command failed'), { code: 1, stderr: response });
      return { stdout: JSON.stringify({ ...JSON.parse(reply.stdout), ...response }) };
    });
    await runtime.submit(id, 'Run the command.', 'lost-identity');
    for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) if (view.status !== 'running') break;
    expect(shell).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(locations.binding('docker')).toBeUndefined();
    expect(locations.settings()).toMatchObject({ enabled: ['docker'], defaultLocation: 'docker',
      locations: expect.arrayContaining([{ id: 'docker', directory: '/workspace', error: expect.stringMatching(cause) }]) });
    expect(await runtime.get(observer.id)).toMatchObject({ workspaceUnavailable: true });

    // The operator restores Docker with a new volume. Retry must probe it and preserve the old chats' pinned identity.
    docker.mockImplementation(async (program, args) => {
      const reply = await engine(program, args);
      return args[0] === 'volume' ? { stdout: JSON.stringify({ ...JSON.parse(reply.stdout), CreatedAt: '2026-12-02T00:00:00Z' }) } : reply;
    });
    docker.mockClear();
    await locations.save({ ...locations.settings() });
    expect(docker.mock.calls.map(([, args]) => args[0])).toEqual(['info', 'volume', 'image']);
    expect(locations.binding('docker')?.scope).toBeDefined();
    expect(locations.binding('docker')?.scope).not.toBe(original?.scope);
    expect(locations.settings().locations.find(location => location.id === 'docker')).not.toHaveProperty('error');
    expect(await runtime.create({})).toMatchObject({ location: 'docker' });
    expect(await runtime.get(observer.id)).toMatchObject({ workspaceUnavailable: true });
  } finally { unsubscribe(); await runtime.close(); }
});

it('keeps a request from before a restart without Docker visible and decidable', async () => {
  const options = {
    dataDir: join(root, '.data'),
    mockResponse: (ctx: { messages: { role: string }[] }) => ctx.messages.some(message => message.role === 'toolResult')
      ? fauxAssistantMessage('Done.') : fauxAssistantMessage(fauxToolCall('bash', { command: 'npm test' }), { stopReason: 'toolUse' })
  };
  await (await createRuntime({ dataDir: options.dataDir })).close();
  const project = await loadWorkspaceLocations({ dataDir: options.dataDir, enabledExtensions, projectShell });
  await project.workspaceApproval.locations.save({ enabled: ['docker'], defaultLocation: 'docker', revision: 0 });
  const before = await createRuntime({ ...options, ...project });
  let id: string;
  try {
    ({ id } = await before.create({}));
    await before.submit(id, 'Run the tests.', 'restart');
    for await (const view of before.watch(id, AbortSignal.timeout(5000))) if (view.liveTools.some(tool => tool.approval)) break;
  } finally { await before.close(); }

  docker.mockRejectedValue(Object.assign(new Error('Command failed: docker info'), { code: 1, stderr: 'Cannot connect to the Docker daemon.\n' }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const after = await createRuntime(options, () => loadWorkspaceLocations({ dataDir: options.dataDir, enabledExtensions, projectShell }));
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

it('rejects conflicting host readers and leaves Docker alone without project tools', async () => {
  await expect(loadWorkspaceLocations({ dataDir: root, enabledExtensions: [...enabledExtensions, 'pipal.project-read'], projectShell }))
    .rejects.toThrow('Enable either the workspace project reader or the host project reader, not both.');
  const project = await loadWorkspaceLocations({ dataDir: root, enabledExtensions: ['pipal.delegate'] });
  expect(project).toMatchObject({ extensions: [] });
  await expect(project.workspaceApproval.locations.save({ revision: 0, enabled: ['local'], defaultLocation: 'local' }))
    .rejects.toThrow('extensions.enabled');
  expect(docker).not.toHaveBeenCalled();
});

it('clones on demand into an isolated staging mount and publishes only completed checkouts', async () => {
  const offline = await createProjectTools(projectShell);
  const enabled = await createProjectTools({ ...projectShell, allow_git_clone: true });
  expect(offline.shell.tools?.map(tool => tool.name)).toEqual(['bash']);
  expect(enabled.scope).not.toBe(offline.scope);
  const clone = enabled.shell.tools!.find(tool => tool.name === 'git_clone')!;
  const url = 'https://code.example/team/project.git';
  const checkout = (directory: string, remote = url) => clone.execute({ directory, url: remote }, {} as never, { value: () => undefined } as never);
  let exitCode = 0;
  const network = vi.spyOn(NodeExecutionEnv.prototype, 'exec').mockImplementation(async ([, , , name]) => {
    const create = docker.mock.calls.find(([, args]) => args[0] === 'create' && args[2] === name)![1];
    const mount = create[create.indexOf('--mount') + 1];
    expect(mount).toMatch(/^type=volume,source=test-volume,target=\/workspace,volume-nocopy,volume-subpath=\.pipal-clone-[\w-]+$/);
    expect(create.filter(arg => arg === '--mount')).toHaveLength(1);
    expect(create).toContain('--network=bridge');
    expect(create[create.indexOf('--workdir') + 1]).toBe('/tmp');
    expect(create.slice(create.indexOf('git'))).toEqual(['git', '-c', 'core.hooksPath=/dev/null', 'clone', '--progress', '--template=', '--', url, '/workspace']);
    expect(create).toContain('GIT_ALLOW_PROTOCOL=https');
    await writeFile(join(root, mount.split('volume-subpath=')[1], 'README'), 'fixture');
    return { ok: true, value: { exitCode } };
  });
  for (const remote of ['file:///tmp/repo', 'https://user:secret@code.example/repo']) {
    await expect(checkout('sample', remote)).rejects.toThrow('repository URL');
  }
  await expect(checkout('../outside')).rejects.toThrow('directory name');
  expect(docker.mock.calls.filter(([, args]) => args[0] === 'create')).toHaveLength(0);
  exitCode = 128;
  await expect(checkout('sample')).rejects.toThrow('Git clone exited with code 128');
  expect(await readdir(root)).toEqual([]);
  exitCode = 0;
  await expect(checkout('sample')).resolves.toMatchObject({ output: [{ text: 'Cloned into /workspace/sample' }] });
  await expect(checkout('sample')).rejects.toThrow('already exists');
  expect(await readdir(root)).toEqual(['sample']);
  expect(await readFile(join(root, 'sample', 'README'), 'utf8')).toBe('fixture');
  expect(network).toHaveBeenCalledTimes(2);
  const creates = docker.mock.calls.map(([, args]) => args).filter(args => args[0] === 'create');
  expect(creates.filter(args => args.includes('node')).every(args => args.includes('--network=none'))).toBe(true);
  docker.mockImplementation((program, args) => args[0] === 'inspect' ? Promise.resolve({ stdout: '<no value>' }) : engine(program, args));
  await expect(checkout('another')).rejects.toThrow('volume-subpath');
  expect(network).toHaveBeenCalledTimes(2);
  expect(await readdir(root)).toEqual(['sample']);
});

it('discards a clone stopped as preparation finishes', async () => {
  const { shell } = await createProjectTools({ ...projectShell, allow_git_clone: true });
  const clone = shell.tools!.find(tool => tool.name === 'git_clone')!;
  const stop = new AbortController();
  const worker = attach.getMockImplementation()!;
  attach.mockImplementationOnce(args => worker(args).once('close', () => stop.abort()));
  await expect(clone.execute({ directory: 'sample', url: 'https://code.example/repo.git' }, {} as never,
    { abortSignal: stop.signal, value: () => undefined } as never)).rejects.toThrow(/abort/i);
  expect(await readdir(root)).toEqual([]);
});

it('discards a stopped clone before another project action can run', async () => {
  const { shell } = await createProjectTools({ ...projectShell, allow_git_clone: true });
  const clone = shell.tools!.find(tool => tool.name === 'git_clone')!;
  const started = Promise.withResolvers<void>();
  const stop = new AbortController();
  vi.spyOn(NodeExecutionEnv.prototype, 'exec').mockImplementation(async () => {
    started.resolve();
    await new Promise(resolve => stop.signal.addEventListener('abort', resolve, { once: true }));
    return { ok: true, value: { exitCode: 1 } };
  });
  const pending = clone.execute({ directory: 'sample', url: 'https://code.example/repo.git' }, {} as never,
    { abortSignal: stop.signal, value: () => undefined } as never);
  await started.promise;
  stop.abort();
  await expect(pending).rejects.toThrow(/abort/i);
  expect(await readdir(root)).toEqual([]);
});

it.each([
  { call: fauxToolCall('git_clone', { url: 'https://code.example/repo.git', directory: 'sample' }),
    result: 'Cloned into /workspace/sample', timedOut: false },
  { call: fauxToolCall('bash', { command: 'git fsck --full', timeout: 600 }),
    result: 'Project command exited with code 0.', timedOut: false },
  { call: fauxToolCall('bash', { command: 'npm test', timeout: 180 }),
    result: 'Project command timed out after 180s.', timedOut: true }
])('uses the command timeout, then restores the reply budget for $result', async ({ call, result, timedOut }) => {
  const clock = manualClock();
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const answering = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
  const project = await loadWorkspaceLocations({ dataDir: root, enabledExtensions, projectShell: { ...projectShell, allow_git_clone: true } },
    );
  await project.workspaceApproval.locations.save({ enabled: ['docker'], defaultLocation: 'docker', revision: 0 });
  vi.spyOn(NodeExecutionEnv.prototype, 'exec').mockImplementation(async (_argv, options, ctx) => {
    options?.onOutput?.('working\n', ctx, { stream: 'stderr' });
    ctx.abortSignal?.addEventListener('abort', () => finish.resolve(), { once: true });
    started.resolve();
    await finish.promise;
    return timedOut ? { ok: false, error: new ExecutionError('timeout', 'timeout') } : { ok: true, value: { exitCode: 0 } };
  });
  const runtime = await createRuntime({
    dataDir: join(root, '.data'), ...project, clock, runTimeoutMs: 120_000,
    mockResponse: async (ctx, options) => {
      const tool = ctx.messages.findLast(message => message.role === 'toolResult');
      if (tool) {
        options?.signal?.addEventListener('abort', () => answer.resolve(), { once: true });
        answering.resolve();
        await answer.promise;
        return fauxAssistantMessage('Done.');
      }
      await clock.advance(30_000); // Model time before the command.
      return fauxAssistantMessage(call, { stopReason: 'toolUse' });
    }
  });
  try {
    const yolo = call.name === 'bash';
    const { id } = await runtime.create({ yolo });
    await runtime.submit(id, 'Check the repository.', 'long-command');
    if (!yolo) for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
      const request = view.liveTools[0]?.approval;
      if (!request) continue;
      await runtime.approveWorkspace(id, request.taskId, true, request.park);
      break;
    }
    await started.promise;
    const worker = id;
    await clock.advance(180_000);
    expect((await runtime.get(worker)).status).toBe('running');
    finish.resolve();
    await answering.promise;
    expect((await runtime.get(worker)).messages.findLast(message => message.role === 'tool'))
      .toMatchObject({ name: call.name, failed: timedOut, text: expect.stringContaining(result) });
    await clock.advance(89_999);
    expect((await runtime.get(id)).status).toBe('running');
    answer.resolve();
    for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
      if (view.status === 'running') continue;
      expect(view.status).toBe('idle');
      expect(view.messages.at(-1)?.text).toBe('Done.');
      return;
    }
    throw new Error('The command received no reply.');
  } finally { finish.resolve(); answer.resolve(); await runtime.close(); }
});
