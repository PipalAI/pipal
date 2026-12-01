import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { defineExtension, defineTool, type Extension, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { FileError } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { withWorkspaceToolTime } from '@pipal/core';
import { projectCoding } from './project-coding.ts';
import { projectShellName } from './extension-names.ts';

const exec = promisify(execFile);
const workspace = '/workspace';
const label = 'pipal.project';
const fileLimit = 512 * 1024;
// Docker Desktop can take several seconds to leave Resource Saver.
const dockerTimeout = 60_000;
const cloneTimeoutSeconds = 3600;
// Bash checks the working directory, then runs the command exactly as `bash -c` would.
const enter = `[ -d "$1" ] || { printf 'No such project directory: %s\\n' "$1" >&2; exit 2; }; cd -P -- "$1" || exit; unset OLDPWD; exec /bin/bash --noprofile --norc -c "$2"`;
export { projectShellName };
export type ProjectShellConfig = { image: string; volume: string; allow_git_clone?: boolean };
type Context = Parameters<NodeExecutionEnv['exec']>[2];
type Attached = { exitCode: number; timedOut?: boolean };

async function docker(args: readonly string[], action: string, signal?: AbortSignal) {
  try {
    const { stdout } = await exec('docker', args, { signal, timeout: dockerTimeout, maxBuffer: 1024 * 1024, windowsHide: true });
    return stdout.trim();
  } catch (error) {
    signal?.throwIfAborted();
    const { code, killed, signal: ended, stderr } = error as { code?: unknown; killed?: boolean; signal?: string; stderr?: string };
    throw new Error(`Could not ${action}: ${code === 'ENOENT' ? 'the docker command is not on PATH.'
      : typeof code === 'string' ? `${(error as Error).message}.`
      : killed ? `Docker did not respond within ${dockerTimeout / 1000} seconds.`
      : stderr?.trim().slice(0, 1000) || (typeof code === 'number' ? `docker exited with code ${code}.` : `docker was stopped by ${ended}.`)}`);
  }
}

// Each argument reaches the container's execve, which caps one at 128 KiB. Windows caps Docker's whole command line.
function tooLong(args: readonly string[]) {
  if (process.platform !== 'win32') return args.some(arg => Buffer.byteLength(arg) >= 128 * 1024);
  return args.reduce((length, arg) => length + arg.length + 3 + (arg.match(/["\\]/g)?.length ?? 0), 0) > 32_000;
}

// `docker start --attach --interactive` with the request on stdin, keeping bounded output.
function send(name: string, input: string, timeoutMs: number, signal?: AbortSignal) {
  return new Promise<Attached & { stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('docker', ['start', '--attach', '--interactive', name], { windowsHide: true });
    let stdout = '', stderr = '', timedOut = false;
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    const settle = () => { clearTimeout(timer); signal?.removeEventListener('abort', kill); };
    child.stdout.setEncoding('utf8').on('data', (text: string) => { if (stdout.length <= 2 * 1024 * 1024) stdout += text; });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { if (stderr.length <= 16 * 1024) stderr += text; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', error => {
      settle();
      reject(new Error(`Could not run the isolated project container: ${error.message}.`));
    });
    child.on('close', (code, exitSignal) => {
      settle();
      resolve({ exitCode: code ?? 128 + (exitSignal ? constants.signals[exitSignal] : 0), timedOut, stdout, stderr });
    });
  });
}

export async function createProjectTools({ image, volume, allow_git_clone: allowClone = false }: ProjectShellConfig) {
  async function removeLeftovers(signal?: AbortSignal) {
    const list = () => docker(['ps', '--all', '--quiet', '--filter', `label=${label}=${volume}`], 'list project containers', signal);
    const ids = (await list()).split(/\s+/).filter(Boolean);
    if (!ids.length) return;
    await docker(['rm', '--force', '--volumes', ...ids], 'remove earlier project containers', signal).catch(async error => {
      if (await list()) throw error;
    });
  }
  async function checkVolume(signal?: AbortSignal) {
    const info = JSON.parse(await docker(['volume', 'inspect', '--format', '{{json .}}', volume], `inspect the Docker project volume ${volume}`, signal));
    if (info.Name !== volume || info.Driver !== 'local' || info.Scope !== 'local' || Object.keys(info.Options ?? {}).length) {
      throw new Error(`The Docker project volume ${volume} must be a plain local volume without driver options or host binds.`);
    }
    if (typeof info.CreatedAt !== 'string' || !info.CreatedAt) throw new Error(`The Docker project volume ${volume} has no creation timestamp.`);
    return info.CreatedAt;
  }
  const [engine, projectVolume, projectImage] = await Promise.allSettled([
    docker(['info', '--format', '{{.NCPU}}'], 'reach the Docker engine'),
    checkVolume(),
    docker(['image', 'inspect', '--format', '{{.Os}} {{.Id}}', image], `inspect the project image ${image}`)
  ]);
  if (engine.status === 'rejected') throw engine.reason;
  if (projectVolume.status === 'rejected') throw projectVolume.reason;
  if (projectImage.status === 'rejected') throw projectImage.reason;
  const engineCpus = Number(engine.value);
  // Docker rejects a CPU limit above the engine's CPU count.
  const cpus = Math.min(2, Number.isSafeInteger(engineCpus) && engineCpus > 0 ? engineCpus : 1);
  const createdAt = projectVolume.value;
  const [os, imageId] = projectImage.value.split(' ');
  if (os !== 'linux') throw new Error(`The project image ${image} is not a Linux image.`);
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId ?? '')) throw new Error(`Docker reported an unexpected ID for the project image ${image}.`);
  // Old approvals remain valid for offline projects. Enabling network clones requires a fresh grant.
  const identity = [imageId, volume, createdAt];
  if (allowClone) identity.push('git_clone');
  const scope = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const source = await readFile(new URL('./project-files.mjs', import.meta.url), 'utf8');
  const cloneStageSource = allowClone ? await readFile(new URL('./clone-stage.mjs', import.meta.url), 'utf8') : '';
  const environment = new NodeExecutionEnv({ cwd: process.cwd() });

  // Calls share the volume, so they run one at a time in arrival order. Stopping a queued call removes it.
  let queue = Promise.resolve();
  async function exclusive<T>(ctx: Context, operation: () => Promise<T>) {
    const signal = ctx.abortSignal;
    signal?.throwIfAborted();
    const previous = queue;
    let release = () => {};
    const done = new Promise<void>(resolve => { release = resolve; });
    // A call stopped while it waits releases its slot at once; later calls still wait for the earlier ones.
    queue = previous.then(() => done);
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
        void previous.then(() => { signal?.removeEventListener('abort', abort); resolve(); });
      });
      return await operation();
    } finally { release(); }
  }

  const createArgs = (name: string, timeout: number, command: readonly string[], interactive: boolean, cloneStage?: string) => [
    'create', '--name', name, '--label', `${label}=${volume}`, ...(interactive ? ['--interactive'] : []),
    '--rm', '--pull=never', '--init', cloneStage ? '--network=bridge' : '--network=none', '--read-only',
    '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--no-healthcheck',
    '--pids-limit=128', '--memory=1g', `--cpus=${cpus}`, '--log-driver=none', '--env=HOME=/tmp',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--mount', `type=volume,source=${volume},target=${workspace},volume-nocopy` + (cloneStage ? `,volume-subpath=${cloneStage}` : ''),
    '--workdir', cloneStage ? '/tmp' : workspace, '--entrypoint', '/usr/bin/timeout', imageId,
    '--kill-after=2s', `${timeout}s`, ...command
  ];
  // A container that an earlier Pipal process started can still be running in the volume. The first call removes it.
  // Calls run only after the runtime holds the store lock, so a second host started by mistake never stops this one's.
  let stale = true;
  async function run<T extends Attached>(command: readonly string[], timeout: number, signal: AbortSignal | undefined, interactive: boolean,
    attach: (name: string) => Promise<T>, cloneStage?: string) {
    const name = 'pipal-project-' + randomUUID();
    try {
      if (await checkVolume(signal) !== createdAt) throw new Error('The project volume changed. Restart Pipal to use it.');
      if (stale) {
        await removeLeftovers(signal);
        stale = false;
      }
      await docker(createArgs(name, timeout, command, interactive, cloneStage), 'create the isolated project container', signal).catch((error: Error) => {
        // The image ID is pinned at startup, so a rebuilt and pruned tag no longer resolves.
        throw /No such image/i.test(error.message) ? new Error('The project image changed or was removed. Restart Pipal to use the current image.') : error;
      });
      if (cloneStage) {
        // An older Engine can ignore an unfamiliar API field. Verify the mount before starting networked Git.
        const mounted = await docker(['inspect', '--format', '{{(index .HostConfig.Mounts 0).VolumeOptions.Subpath}}', name],
          'verify Docker volume-subpath support for git_clone', signal);
        if (mounted !== cloneStage) throw new Error('Git clone needs a Docker CLI and engine with volume-subpath support (26 or later).');
      }
      const started = performance.now();
      const result = await attach(name);
      signal?.throwIfAborted();
      // GNU timeout exits 124, or 137 after --kill-after. Before the deadline, those are the command's own exit codes.
      if (result.timedOut || ([124, 137].includes(result.exitCode) && performance.now() - started >= timeout * 1000)) {
        throw new Error(`Project command timed out after ${timeout}s.`);
      }
      return result;
    } finally {
      await docker(['rm', '--force', '--volumes', name], 'remove the project container').catch(() => { stale = true; });
    }
  }

  const longest = createArgs('pipal-project-' + randomUUID(), 3600, [], false);
  function streamCommand(command: string[], timeout: number, api: ToolExecutionApi, ctx: Context, cloneStage?: string) {
    return run(command, timeout, ctx.abortSignal, false, async name => {
      const result = await withWorkspaceToolTime(ctx, timeout * 1000, () => environment.exec(['docker', 'start', '--attach', name], {
        timeout: timeout + 3, window: api.outputWindow, onOutput: (text, _context, info) => api.output(text, info.skipped)
      }, ctx));
      if (result.ok) return result.value;
      if (result.error.code === 'timeout') return { exitCode: 124, timedOut: true };
      ctx.abortSignal?.throwIfAborted();
      throw new Error(`Could not run the isolated project container: ${result.error.message}`);
    }, cloneStage);
  }

  async function manageClone(action: 'prepare' | 'publish' | 'discard', stage: string, destination: string, signal?: AbortSignal) {
    const result = await run(['node', '--input-type=module', '-e', cloneStageSource, '--', action, stage, destination], 60, signal, true,
      name => send(name, '', 63_000, signal));
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `Could not ${action} the project checkout.`);
  }

  const gitClone = defineTool({
    name: 'git_clone',
    description: 'Clone a user-requested HTTP(S) Git repository into a new directory in /workspace. Returns its persistent path.',
    parameters: obj({
      url: str({ minLength: 1, maxLength: 4096, description: 'Repository clone URL, without credentials, query, or fragment.' }),
      directory: str({ minLength: 1, maxLength: 255, description: 'New directory name directly under /workspace.' })
    }),
    replay: 'unsafe',
    outputLimits: { retain: 'tail' },
    async execute({ url, directory }, api, ctx) {
      const remote = URL.parse(url);
      if (!remote || !/^https?:\/\//i.test(url) || /[\s\\]/u.test(url) || remote.username || remote.password || /[?#]/.test(url)) {
        throw new Error('Use an HTTP(S) repository URL without credentials, a query, or a fragment.');
      }
      if (!directory.trim() || directory === '.' || directory === '..' || directory.toLowerCase() === '.git'
          || /[/\\\x00-\x1f\x7f]/.test(directory) || Buffer.byteLength(directory) > 255) {
        throw new Error('Choose a single new directory name inside /workspace.');
      }
      return exclusive(ctx, async () => {
        const stage = '.pipal-clone-' + randomUUID();
        await manageClone('prepare', stage, directory, ctx.abortSignal);
        try {
          // Fixed argv and an empty mount. Git gets neither host credentials nor workspace configuration or hooks.
          const command = ['env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/tmp', 'GIT_TERMINAL_PROMPT=0',
            'GIT_CONFIG_NOSYSTEM=1', 'GIT_CONFIG_GLOBAL=/dev/null', `GIT_ALLOW_PROTOCOL=${remote.protocol === 'https:' ? 'https' : 'http:https'}`,
            'git', '-c', 'core.hooksPath=/dev/null', 'clone', '--progress', '--template=', '--', remote.href, workspace];
          const { exitCode } = await streamCommand(command, cloneTimeoutSeconds, api, ctx, stage);
          if (exitCode !== 0) throw new Error(`Git clone exited with code ${exitCode}.`);
          await manageClone('publish', stage, directory, ctx.abortSignal);
        } catch (error) {
          // Stop cancels the fetch; cleanup still gets a bounded offline call before releasing the project queue.
          await manageClone('discard', stage, directory);
          throw error;
        }
        return { output: [{ type: 'text', text: `Cloned into ${workspace}/${directory}` }] };
      });
    }
  });
  const shell: Extension = defineExtension({
    name: projectShellName,
    tools: [defineTool({
      name: 'bash',
      description: 'Run offline Bash in the isolated project at /workspace. Writes persist in the project volume.',
      parameters: obj({
        command: str({ minLength: 1 }),
        description: opt(str({ description: 'Short action label for the transcript, e.g. "Check Docker access".' })),
        working_dir: opt(str({ description: 'Directory inside /workspace. Relative paths start at /workspace.' })),
        timeout: opt(int({ minimum: 1, maximum: 3600, description: 'Command timeout in seconds, separate from the response deadline. Defaults to 60. Allow more time for slow commands.' }))
      }),
      replay: 'unsafe',
      outputLimits: { retain: 'tail' },
      async execute({ command, working_dir = '.', timeout = 60 }, api, ctx) {
        if (!command.trim() || command.includes('\0')) throw new Error('Supply a non-empty Bash command.');
        const cwd = posix.resolve(workspace, working_dir);
        if (cwd.includes('\0') || (cwd !== workspace && !cwd.startsWith(workspace + '/'))) {
          throw new Error('Use a working directory inside /workspace.');
        }
        const args = ['/bin/bash', '--noprofile', '--norc', '-c', enter, 'bash', cwd, command];
        if (tooLong([...longest, ...args])) throw new Error('This command is too long to pass to Docker. Write it to a script with write, then run the script.');
        const { exitCode } = await exclusive(ctx, () => streamCommand(args, timeout, api, ctx));
        return { isError: exitCode !== 0, diagnostics: [{
          severity: exitCode === 0 ? 'info' : 'error', code: 'exit_code', message: `Project command exited with code ${exitCode}.`
        }] };
      }
    }), ...(allowClone ? [gitClone] : [])]
  });

  async function worker(request: object, ctx: Context) {
    const input = JSON.stringify(request);
    const { exitCode, stdout, stderr } = await run(['node', '--input-type=module', '-e', source], 15, ctx.abortSignal, true,
      name => send(name, input, 18_000, ctx.abortSignal));
    const detail = stderr.trim().slice(0, 1000) || 'no error output';
    // GNU timeout exits 127 when it cannot find the program.
    if (exitCode === 127 && /\bnode\b/.test(detail)) throw new Error(`The project image cannot run node: ${detail}. Install Node.js in the image.`);
    if (exitCode !== 0) throw new Error(`Project file operation failed with exit code ${exitCode}: ${detail}`);
    let result;
    try { result = JSON.parse(stdout); }
    catch { throw new Error(`The project file worker returned no result: ${detail}`); }
    if (typeof result.error === 'string') throw result.code === 'not_found' ? new FileError('not_found', result.error) : new Error(result.error);
    return result;
  }
  function projectPath(path: string) {
    if (!path.trim() || path.includes('\0')) throw new Error('Supply a project file path.');
    if (Buffer.byteLength(path) > 4096) throw new Error('Use a project path up to 4 KiB.');
    return posix.relative(workspace, posix.resolve(workspace, path));
  }
  const coding = projectCoding({
    exclusive,
    async read(path, ctx) {
      const { data, size, mtimeMs } = await worker({ path: projectPath(path) }, ctx);
      return { data: Buffer.from(data, 'base64'), size, mtimeMs };
    },
    async write(path, text, ctx) {
      const content = Buffer.from(text);
      if (content.length > fileLimit) throw new Error('The file exceeds the 512 KiB write limit. Use bash for larger files.');
      await worker({ path: projectPath(path), content: content.toString('base64') }, ctx);
    }
  });
  return { shell, coding, scope };
}
