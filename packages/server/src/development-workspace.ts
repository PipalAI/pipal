import { execFile, spawn } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { locks } from 'node:worker_threads';
import { projectShell } from './project-tool-definitions.ts';
import { developmentProject, RuntimeError, withWorkspaceToolTime } from '@pipal/core';
import { developmentProjectName } from '@pipal/core/contracts';
import type { Context } from '@earendil-works/chord/context';
import { projectCoding } from './project-coding.ts';
import { waitForWorker } from './project-worker.ts';
import { localBackgroundJobTools } from './local-background-jobs.ts';

export type DevelopmentConfig = { host: string; user: string; ssh_config?: string; projects_root?: string; projects?: Record<string, string> };
type RemoteProject = { id: string; directory: string; identity: string };

type Lifecycle = { signal?: AbortSignal; unavailable?(error: Error): void; projectsChanged?(): void };

export function createDevelopmentTools(config: DevelopmentConfig, lifecycle: Lifecycle = {}) {
  return persistentTools(config, lifecycle);
}

export function localWorkspaceAccount() {
  let account: string | undefined;
  try { account = userInfo().username; } catch { /* A container UID may lack a passwd entry. */ }
  if (!account || !['darwin', 'linux'].includes(process.platform) || !process.getuid?.() || !process.geteuid?.()) {
    return { account, setup: 'Run Pipal as an unprivileged Linux or macOS user to enable this machine.' } as const;
  }
  return { account };
}

export async function createLocalTools(directory: string, jobsDirectory: string, lifecycle: Lifecycle = {}) {
  const { account, setup } = localWorkspaceAccount();
  if (setup) throw new Error(setup);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // macOS hostnames can change with the network. Pin the platform UUID across restarts.
  let machine: string | undefined;
  if (process.platform === 'darwin') {
    const { stdout } = await promisify(execFile)('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 8000 });
    machine = /"IOPlatformUUID"\s*=\s*"([0-9a-f-]+)"/i.exec(stdout)?.[1];
    if (!machine) throw new Error('Could not identify this Mac for the local workspace.');
  }
  return persistentTools({ host: 'local', user: account, projects_root: directory }, lifecycle, { jobsDirectory, machine });
}

// The runner starts both foreground commands and detached jobs. MCP credentials can
// have arbitrary names, so pass only the settings needed by local project tools.
function localProjectEnvironment() {
  const names = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ',
    'XDG_RUNTIME_DIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH'
  ];
  return Object.fromEntries(names.map(name => [name, process.env[name]]));
}

async function persistentTools(config: DevelopmentConfig, lifecycle: Lifecycle, local?: { jobsDirectory: string; machine?: string }) {
  const runnerUrl = new URL('../src/development-runner.mjs', import.meta.url);
  const [runner, fileWorker] = await Promise.all([runnerUrl, new URL('../src/project-files.mjs', import.meta.url)]
    .map(url => readFile(url, 'utf8')));
  const runnerArgs = local ? ['--input-type=module', '-e', runner] : [
    '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes', '-oForwardAgent=no',
    '-oForwardX11=no', '-oConnectTimeout=8', '-oServerAliveInterval=10', '-oServerAliveCountMax=3',
    ...(config.ssh_config ? ['-F', config.ssh_config] : []), '-l', config.user, '--', config.host,
    "exec node --input-type=module -e '" + runner.replaceAll("'", "'\\''") + "'"];

  async function invoke(request: { directory: string; timeout: number; operation: string; [key: string]: unknown },
    signal?: AbortSignal, output?: (text: string) => void) {
    if (lifecycle.signal) signal = signal ? AbortSignal.any([lifecycle.signal, signal]) : lifecycle.signal;
    signal?.throwIfAborted();
    const directFile = local && (request.operation === 'read' || request.operation === 'change');
    const child = local
      ? spawn(process.execPath, directFile ? [fileURLToPath(runnerUrl)] : runnerArgs, { env: localProjectEnvironment() })
      : spawn('ssh', runnerArgs, { windowsHide: true });
    let stdout = '', stderr = '', overflow = false;
    child.stdout.setEncoding('utf8').on('data', (part: string) => {
      if (signal?.aborted) return;
      if (output) output(part);
      else if (stdout.length + part.length <= 1024 * 1024) stdout += part;
      else { overflow = true; child.kill(); }
    });
    child.stderr.setEncoding('utf8').on('data', (part: string) => {
      stderr = (stderr + part).slice(-2048);
      if (!signal?.aborted) output?.(part);
    });
    // Close the runner's input lease to cancel the command, even over SSH.
    const closed = waitForWorker(child, (request.timeout + 12) * 1000, signal, () => {
      child.stdin.destroy();
      child.kill();
    });
    child.stdin.write(JSON.stringify({ ...request, user: config.user, localMachineId: local?.machine }) + '\n');
    const { code, ended } = await closed.catch(error => {
      if (!signal?.aborted) lifecycle.unavailable?.(error);
      throw error;
    });
    signal?.throwIfAborted();
    if (overflow || ended) {
      const error = new Error(overflow ? 'Development tool output exceeded its limit.' : 'Development command was interrupted.');
      if (!local && !overflow) lifecycle.unavailable?.(error);
      throw error;
    }
    if (directFile && code === 124) stderr = `Development command timed out after ${request.timeout} seconds.`;
    if (!local && code === 255) {
      // OpenSSH and Bash can both exit 255. A read-only probe distinguishes a lost
      // connection without repeating the command.
      if (request.operation === 'bash') await inspect(request.directory, signal);
      else {
        const error = new Error(stderr.trim() || 'The SSH connection closed.');
        lifecycle.unavailable?.(error);
        throw error;
      }
    }
    if (code === 254 && request.identity) {
      // The runner reserves 254 for changed directories. Bash can choose it too:
      // verify that rare command status against the directory, regardless of its output.
      const current = request.operation === 'bash' ? await inspect(request.directory, signal).catch(() => undefined) : undefined;
      signal?.throwIfAborted();
      if (current !== request.identity) {
        const index = bindings.findIndex(project => project.directory === request.directory && project.identity === request.identity);
        if (index !== -1) bindings.splice(index, 1);
        if (request.operation === 'openProject') lifecycle.unavailable?.(new Error('The projects directory changed. Retry this location in Settings.'));
        else if (index !== -1) lifecycle.projectsChanged?.();
      }
    }
    return { code: code ?? 1, stdout, stderr };
  }

  const localMachine = local ? '' : await readFile('/etc/machine-id', 'utf8').catch(() => '');
  async function inspect(directory: string, signal?: AbortSignal): Promise<string> {
    const result = await invoke({ operation: 'inspect', directory, timeout: 8 }, signal);
    if (result.code) throw new RuntimeError(503, `Cannot open development directory ${directory}: ${result.stderr.trim()}`);
    const { identity, machine, uid } = JSON.parse(result.stdout);
    if (typeof identity !== 'string' || !identity || (!local && machine === localMachine.trim() && uid === process.getuid?.())) {
      throw new Error('Configure a development account separate from the Pipal service account.');
    }
    return identity;
  }
  function scoped(project: RemoteProject) {
    const scope = hash('sha256', JSON.stringify([local ? 'local' : 'ssh', config.host, config.user, project.id, project.identity]));
    return { ...project, scope };
  }
  const configured = new Map(Object.entries(config.projects ?? {}));
  const aliasByDirectory = new Map<string, string>();
  for (const [id, directory] of configured) aliasByDirectory.set(directory, id);
  const bindings = await Promise.all(Array.from(configured, async ([id, directory]) =>
    scoped({ id, directory, identity: await inspect(directory) })
  ));
  const directory = config.projects_root ?? bindings[0]?.directory;
  if (!directory) throw new Error('Configure a directory for development projects.');
  const nested = !config.projects_root;
  const parent = nested ? posix.join(directory, '.pipal-projects') : directory;
  const identity = bindings.find(project => project.directory === directory)?.identity ?? await inspect(directory);
  const catalog = { directory, nested, identity, namePattern: developmentProjectName.source, timeout: 8 };
  const listed = await invoke({ ...catalog, operation: 'listProjects' });
  if (listed.code) throw new Error(`Cannot list development projects: ${listed.stderr.trim()}`);
  const discovered: RemoteProject[] = JSON.parse(listed.stdout);
  for (const project of discovered.sort((a, b) => a.id.localeCompare(b.id))) {
    if (!configured.has(project.id) && !aliasByDirectory.has(project.directory)) bindings.push(scoped(project));
  }
  async function openProject(name: string) {
    if (!developmentProjectName.test(name)) throw new RuntimeError(400, 'Choose a valid project name.');
    let project: RemoteProject;
    const directory = configured.get(name);
    if (directory) {
      project = { id: name, directory, identity: await inspect(directory) };
    } else {
      const alias = aliasByDirectory.get(posix.join(parent, name));
      if (alias) throw new RuntimeError(409, `This directory is already available as “${alias}”.`);
      const result = await invoke({ ...catalog, operation: 'openProject', name });
      if (result.code) throw new RuntimeError(503, `Cannot open the development project: ${result.stderr.trim()}`);
      const opened = JSON.parse(result.stdout);
      if (opened.conflict) throw new RuntimeError(409, 'A file or symbolic link already uses this name. Choose another project name.');
      project = opened;
    }
    // Concurrent first sends can open the same directory while either SSH call is in flight.
    const index = bindings.findIndex(item => item.id === name);
    if (bindings[index]?.identity === project.identity) return;
    if (index === -1) bindings.push(scoped(project));
    else bindings[index] = scoped(project);
    lifecycle.projectsChanged?.();
  }
  function binding(ctx: Context) {
    const scope = ctx.value(developmentProject);
    const bound = bindings.find(item => item.scope === scope);
    if (!bound) throw new Error('Select a development project in a new chat.');
    return bound;
  }
  const shell = projectShell(async (input, api, ctx) => {
    const { directory, identity } = binding(ctx);
    const result = await withWorkspaceToolTime(ctx, input.timeout * 1000, () => invoke({
      operation: 'bash', directory, identity, ...input
    }, ctx.abortSignal, text => api.output(text)));
    return result.code;
  }, local ? localBackgroundJobTools(local.jobsDirectory, binding, invoke) : []);
  const fileLock = randomUUID();
  const coding = projectCoding({
    root: ctx => binding(ctx).directory,
    async file(path, ctx, change) {
      const { directory, identity, scope } = binding(ctx);
      const target = posix.resolve(directory, path);
      const mode = local ? { operation: change ? 'change' : 'read' } : { operation: 'file', worker: fileWorker };
      // Named SSH projects can nest. Serialize access by absolute path across those roots.
      const key = configured.size ? target : scope;
      const result = await locks.request(fileLock + ':' + key, { signal: ctx.abortSignal }, () =>
        invoke({ directory, identity, ...mode, timeout: 20,
          file: { path: posix.relative(directory, target), ...change } }, ctx.abortSignal));
      if (result.code) throw new Error(result.stderr.trim() || 'Development file operation failed.');
      return result;
    }
  });
  return { shell, coding, scope: 'development', projects: bindings, openProject };
}
