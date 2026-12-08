import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecutionError } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createRuntime } from '@pipal/core';
import type { ConversationSnapshot } from '@pipal/core/contracts';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { createProjectTools, projectShellName } from '../src/project-shell.ts';

type Options = { timeout?: number; signal?: AbortSignal };
const docker = vi.hoisted(() => vi.fn<(args: string[], options?: Options) => Promise<{ stdout: string }>>());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = (_program: string, args: string[], options?: Options) => docker(args, options);
  return { ...actual, execFile: Object.assign(() => {}, { [promisify.custom]: execFile }) };
});

const config = { image: 'test-image', volume: 'test-volume' };
const imageId = 'sha256:' + 'a'.repeat(64);
const failure = (stderr: string) => Object.assign(new Error('Command failed'), { code: 1, stderr });
function engine(replies: Record<string, string | Error> = {}) {
  const defaults: Record<string, string> = { info: '12', image: `linux ${imageId}`, volume: JSON.stringify({
    Name: config.volume, Driver: 'local', Scope: 'local', Options: null, CreatedAt: '2026-11-27T00:00:00Z'
  }) };
  docker.mockReset().mockImplementation(async ([kind]) => {
    const reply = replies[kind] ?? defaults[kind] ?? '';
    if (reply instanceof Error) throw reply;
    return { stdout: reply };
  });
}
beforeEach(() => engine());
afterEach(() => vi.restoreAllMocks());

const creates = () => docker.mock.calls.flatMap(([args]) => args[0] === 'create' ? [args] : []);
type Exec = NodeExecutionEnv['exec'];
const attach = (implementation: (...args: Parameters<Exec>) => ReturnType<Exec>) =>
  vi.spyOn(NodeExecutionEnv.prototype, 'exec').mockImplementation(implementation);

type Call = ReturnType<typeof fauxToolCall>;
// Each conversation runs the calls listed under a word in its first message.
async function open(scripts: Record<string, Call[]>, lifecycle: Parameters<typeof createProjectTools>[1] = {}) {
  const { shell } = await createProjectTools(config, lifecycle);
  const dataDir = await mkdtemp(join(tmpdir(), 'pipal-project-shell-'));
  const runtime = await createRuntime({
    dataDir, extensions: [shell],
    agent: { instructions: '', model: 'faux/faux-1' },
    mockResponse: ctx => {
      const prompt = JSON.stringify(ctx.messages.find(msg => msg.role === 'user'));
      const calls = Object.entries(scripts).find(([word]) => prompt.includes(word))?.[1] ?? [];
      const call = calls[ctx.messages.filter(msg => msg.role === 'toolResult').length];
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  });
  onTestFinished(async () => {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function until(id: string, done: (state: ConversationSnapshot) => boolean) {
    for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) if (done(state)) return state;
    throw new Error('The conversation did not reach the expected state.');
  }
  return {
    runtime, until,
    async send(word: string) {
      const { id } = await runtime.create();
      await runtime.submit(id, word, word);
      return id;
    },
    async results(id: string) {
      return (await until(id, state => state.status !== 'running')).messages.filter(msg => msg.role === 'tool');
    }
  };
}
async function run(...calls: Call[]) {
  const session = await open({ check: calls });
  return session.results(await session.send('check'));
}

it('rejects a volume with host driver options', async () => {
  engine({ volume: JSON.stringify({
    Name: config.volume, Driver: 'local', Scope: 'local', Options: { type: 'none', o: 'bind', device: '/tmp/example' }
  }) });
  await expect(createProjectTools(config)).rejects.toThrow(/without driver options/);
});

it('names the unavailable engine, volume or image at startup', async () => {
  const cases: [Record<string, string | Error>, string][] = [
    [{ info: failure('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n') },
      'Could not reach the Docker engine: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'],
    [{ info: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) }, 'Could not reach the Docker engine: the docker command is not on PATH.'],
    [{ info: Object.assign(new Error('Command failed'), { killed: true, code: null }) },
      'Could not reach the Docker engine: Docker did not respond within 60 seconds.'],
    [{ volume: failure('Error response from daemon: get test-volume: no such volume\n') },
      'Could not inspect the Docker project volume test-volume: Error response from daemon: get test-volume: no such volume'],
    [{ image: failure('Error response from daemon: No such image: test-image:latest\n') },
      'Could not inspect the project image test-image: Error response from daemon: No such image: test-image:latest'],
    [{ image: `windows ${imageId}` }, 'The project image test-image is not a Linux image.']
  ];
  for (const [replies, message] of cases) {
    engine(replies);
    await expect(createProjectTools(config)).rejects.toThrow(message);
  }
});

it('removes containers an earlier process left on the first call and limits CPUs to what the engine has', async () => {
  attach(async () => ({ ok: true, value: { exitCode: 0 } }));
  engine({ info: '1', ps: 'c1\nc2' });
  await createProjectTools(config);
  // Startup only reads Docker state: a second host started on a live data directory must not stop this one's calls.
  expect(docker.mock.calls.map(([args]) => args[0])).not.toContain('ps');
  docker.mockClear();
  await run(fauxToolCall('bash', { command: 'true' }));
  const calls = docker.mock.calls.map(([args]) => args.join(' '));
  const list = calls.indexOf('ps --all --quiet --filter label=pipal.project=test-volume');
  expect(calls[0]).toBe('info --format {{.NCPU}}');
  expect(list).toBeGreaterThan(calls.findIndex(call => call.startsWith('image inspect')));
  expect(calls[list + 1]).toBe('rm --force --volumes c1 c2');
  expect(calls.findIndex(call => call.startsWith('create'))).toBeGreaterThan(list + 1);
  expect(creates()[0]).toContain('--cpus=1');
  engine({ info: 'unknown' });
  await run(fauxToolCall('bash', { command: 'true' }));
  expect(creates()[0]).toContain('--cpus=1');
});

it('creates each container with exactly the isolation flags and only the project volume', async () => {
  const exec = attach(async () => ({ ok: true, value: { exitCode: 0 } }));
  expect(await run(fauxToolCall('bash', { command: 'make', working_dir: 'build/release', description: 'Build the release' })))
    .toMatchObject([{ failed: false }]);
  const [create, options] = docker.mock.calls.find(([args]) => args[0] === 'create')!;
  const name = create[2];
  expect(name).toMatch(/^pipal-project-[0-9a-f-]{36}$/);
  expect(create).toEqual([
    'create', '--name', name, '--label', 'pipal.project=test-volume', '--rm', '--pull=never', '--init', '--network=none',
    '--read-only', '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--no-healthcheck',
    '--pids-limit=128', '--memory=1g', '--cpus=2', '--log-driver=none', '--env=HOME=/tmp',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--mount', 'type=volume,source=test-volume,target=/workspace,volume-nocopy',
    '--workdir', '/workspace', '--entrypoint', '/usr/bin/timeout', imageId, '--kill-after=2s', '60s',
    '/bin/bash', '--noprofile', '--norc', '-c', expect.stringContaining('No such project directory'), 'bash', '/workspace/build/release', 'make'
  ]);
  expect(options).toMatchObject({ timeout: 60_000, signal: expect.any(AbortSignal) });
  expect(exec.mock.calls[0][0]).toEqual(['docker', 'start', '--attach', name]);
  expect(docker.mock.calls.at(-1)).toEqual([['rm', '--force', '--volumes', name], expect.objectContaining({ signal: undefined })]);
});

it.skipIf(!existsSync('/bin/bash'))('enters an existing working directory as bash -c would and creates no missing one', async () => {
  attach(async () => ({ ok: true, value: { exitCode: 0 } }));
  await run(fauxToolCall('bash', { command: 'pwd', working_dir: 'src' }));
  const [bash, ...flags] = creates()[0].slice(creates()[0].indexOf('/bin/bash'), -3);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pipal-project-dir-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  // The same wrapper, run by the host's Bash in place of the container's.
  const enter = (dir: string, command: string) => spawnSync(bash, [...flags, 'bash', dir, command], { cwd: root, encoding: 'utf8' });
  expect(enter(join(root, 'src'), 'pwd; echo "$0 $#"')).toMatchObject({ status: 0, stdout: `${join(root, 'src')}\n/bin/bash 0\n` });
  expect(enter(join(root, 'build/release'), 'touch made')).toMatchObject({
    status: 2, stdout: '', stderr: `No such project directory: ${join(root, 'build/release')}\n`
  });
  expect(existsSync(join(root, 'build'))).toBe(false);
});

it('rejects a working directory outside the project before creating a container', async () => {
  expect(await run(fauxToolCall('bash', { command: 'pwd', working_dir: '../' }))).toMatchObject([{
    failed: true, text: expect.stringContaining('inside /workspace')
  }]);
  expect(creates()).toEqual([]);
});

it('reports a non-zero exit code as a failure and keeps stderr in the output', async () => {
  attach(async (_command, options, ctx) => {
    options?.onOutput?.('compiling\n', ctx, { stream: 'stdout' });
    options?.onOutput?.('error: missing semicolon\n', ctx, { stream: 'stderr' });
    return { ok: true, value: { exitCode: 7 } };
  });
  const [result] = await run(fauxToolCall('bash', { command: 'make' }));
  expect(result).toMatchObject({ failed: true, text: expect.stringContaining('compiling\nerror: missing semicolon\n') });
  expect(result.text).toContain('Project command exited with code 7.');
});

it('detects a timeout by elapsed time, not by the exit code alone', async () => {
  const outcomes = [
    async () => ({ ok: true as const, value: { exitCode: 124 } }),
    async () => {
      await new Promise(resolve => setTimeout(resolve, 1100));
      return { ok: true as const, value: { exitCode: 137 } };
    },
    async () => ({ ok: false as const, error: new ExecutionError('timeout', 'timeout') })
  ];
  attach(async (_command, options, ctx) => {
    options?.onOutput?.('partial output\n', ctx, { stream: 'stdout' });
    return outcomes.shift()!();
  });
  const results = await run(
    fauxToolCall('bash', { command: 'timeout 1 sleep 5', timeout: 30 }),
    fauxToolCall('bash', { command: 'trap "" TERM; sleep 9', timeout: 1 }),
    fauxToolCall('bash', { command: 'sleep 90' })
  );
  expect(results.map(result => result.failed)).toEqual([true, true, true]);
  expect(results[0].text).toContain('Project command exited with code 124.');
  expect(results[0].text).not.toContain('timed out');
  expect(results[1].text).toMatch(/partial output[\s\S]*Project command timed out after 1s\./);
  expect(results[2].text).toMatch(/partial output[\s\S]*Project command timed out after 60s\./);
  for (const [index, create] of creates().entries()) {
    expect(docker).toHaveBeenCalledWith(['rm', '--force', '--volumes', create[2]], expect.anything());
    expect(create[create.indexOf('--kill-after=2s') + 1]).toBe(['30s', '1s', '60s'][index]);
  }
});

it('stops a running command, keeps its output, and still removes the container', async () => {
  attach(async (_command, options, ctx) => {
    options?.onOutput?.('started\n', ctx, { stream: 'stdout' });
    await new Promise(resolve => ctx.abortSignal?.addEventListener('abort', resolve, { once: true }));
    return { ok: false, error: new ExecutionError('aborted', 'aborted') };
  });
  const session = await open({ stop: [fauxToolCall('bash', { command: 'sleep 100' })] });
  const id = await session.send('stop');
  await session.until(id, state => state.liveTools.some(tool => tool.output.includes('started')));
  await session.runtime.stop(id);
  expect(await session.results(id)).toMatchObject([{ failed: true, text: expect.stringContaining('started') }]);
  const name = creates()[0][2];
  // The removal must not share the stopped call's abort signal.
  await vi.waitFor(() => expect(docker.mock.calls.at(-1)).toEqual([
    ['rm', '--force', '--volumes', name], expect.objectContaining({ signal: undefined })
  ]), 5000);
});

it('queues calls from other conversations in order, and a queued call can be stopped', async () => {
  const started: string[] = [];
  const finish: (() => void)[] = [];
  attach(async () => {
    started.push(creates().at(-1)!.at(-1)!);
    await new Promise<void>(resolve => finish.push(resolve));
    return { ok: true, value: { exitCode: 0 } };
  });
  const session = await open(Object.fromEntries(['first', 'second', 'third'].map(word => [word, [fauxToolCall('bash', { command: `echo ${word}` })]])));
  // The slot appears before execute() reaches the queue, so give each call time to get there.
  const queued = async (id: string) => {
    await session.until(id, state => state.liveTools.some(tool => tool.name === 'bash'));
    await new Promise(resolve => setTimeout(resolve, 100));
  };
  const first = await session.send('first');
  await vi.waitFor(() => expect(started).toEqual(['echo first']), 5000);
  const second = await session.send('second');
  await queued(second);
  expect(creates()).toHaveLength(1);
  await session.runtime.stop(second);
  expect(await session.results(second)).toMatchObject([{ failed: true, text: expect.stringContaining('aborted') }]);
  const third = await session.send('third');
  await queued(third);
  expect(started).toEqual(['echo first']);
  expect(creates()).toHaveLength(1);
  finish.shift()!();
  await vi.waitFor(() => expect(started).toEqual(['echo first', 'echo third']), 5000);
  finish.shift()!();
  expect(await session.results(first)).toMatchObject([{ failed: false }]);
  expect(await session.results(third)).toMatchObject([{ failed: false }]);
  expect(creates()).toHaveLength(2);
});

it('removes a container whose cleanup failed before starting the next one', async () => {
  attach(async () => ({ ok: true, value: { exitCode: 0 } }));
  const reply = docker.getMockImplementation()!;
  let failures = 1;
  docker.mockImplementation(async (args, options) => {
    if (args[0] === 'rm' && failures-- > 0) throw failure('Error response from daemon: request timed out\n');
    if (args[0] === 'ps') return { stdout: creates()[0]?.[2] ?? '' };
    return reply(args, options);
  });
  await run(fauxToolCall('bash', { command: 'true' }), fauxToolCall('bash', { command: 'true' }));
  const [first, second] = creates().map(args => args[2]);
  const calls = docker.mock.calls.map(([args]) => args);
  const index = calls.findIndex(args => args[0] === 'create' && args[2] === second);
  expect(calls.slice(index - 2, index)).toEqual([
    ['ps', '--all', '--quiet', '--filter', 'label=pipal.project=test-volume'], ['rm', '--force', '--volumes', first]
  ]);
});

it('reports why Docker could not create the container', async () => {
  engine({ create: failure('Error response from daemon: range of CPUs is from 0.01 to 1.00, as there are only 1 CPUs available\n') });
  expect(await run(fauxToolCall('bash', { command: 'true' }))).toMatchObject([{ failed: true, text: expect.stringContaining(
    'Could not create the isolated project container: Error response from daemon: range of CPUs is from 0.01 to 1.00, as there are only 1 CPUs available'
  ) }]);
  engine({ create: failure(`Error response from daemon: No such image: ${imageId}\n`) });
  expect(await run(fauxToolCall('bash', { command: 'true' }))).toMatchObject([{ failed: true, text: expect.stringContaining(
    'The project image changed or was removed. Restart Pipal to use the current image.'
  ) }]);
});

it.each(['volume', 'create', 'command'])('keeps the Docker binding after an ordinary %s failure', async failing => {
  const unavailable = vi.fn();
  attach(async (_command, options, ctx) => {
    options?.onOutput?.('No such image; no such volume\n', ctx, { stream: 'stderr' });
    return { ok: true, value: { exitCode: 1 } };
  });
  const session = await open({ check: [fauxToolCall('bash', { command: 'false' })] }, { unavailable });
  engine({ [failing]: failure('Error response from daemon: request timed out') });
  expect(await session.results(await session.send('check'))).toMatchObject([{ failed: true }]);
  expect(unavailable).not.toHaveBeenCalled();
});

it('refuses a command longer than Docker can pass before it waits for the project', async () => {
  const { shell } = await createProjectTools(config);
  const execute = shell.tools![0].execute({ command: 'echo ' + 'x'.repeat(128 * 1024) }, {} as never, { abortSignal: undefined } as never);
  await expect(execute).rejects.toThrow('too long to pass to Docker');
  expect(creates()).toEqual([]);
});
