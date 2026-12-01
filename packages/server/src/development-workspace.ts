import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { FileError } from '@earendil-works/pi-durable/env';
import { bashDefinition } from './project-tool-definitions.ts';
import { developmentProject, RuntimeError, withWorkspaceToolTime } from '@pipal/core';
import { developmentProjectName } from '@pipal/core/contracts';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { projectCoding } from './project-coding.ts';
import { projectShellName } from './extension-names.ts';

type Context = Parameters<ExecutionEnv['fileInfo']>[1];
export type DevelopmentConfig = { host: string; user: string; ssh_config?: string; projects_root?: string; projects?: Record<string, string> };
type RemoteProject = { id: string; directory: string; identity: string };

type Lifecycle = { signal?: AbortSignal; unavailable?(error: Error): void; projectsChanged?(): void };

export function createDevelopmentTools(config: DevelopmentConfig, lifecycle: Lifecycle = {}) {
  return persistentTools(config, false, lifecycle);
}

export function localWorkspaceAccount() {
  let account: string | undefined;
  try { account = userInfo().username; } catch { /* A container UID may lack a passwd entry. */ }
  if (!account || !['darwin', 'linux'].includes(process.platform) || !process.getuid?.() || !process.geteuid?.()) {
    return { account, setup: 'Run Pipal as an unprivileged Linux or macOS user to enable this machine.' } as const;
  }
  return { account };
}

export async function createLocalTools(directory: string, lifecycle: Lifecycle = {}) {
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
  return persistentTools({ host: 'local', user: account, projects_root: directory }, true, lifecycle, machine);
}

async function persistentTools(config: DevelopmentConfig, local: boolean, lifecycle: Lifecycle, localMachineId?: string) {
  const [runner, fileWorker] = await Promise.all(['development-runner.mjs', 'project-files.mjs'].map(name =>
    readFile(new URL(name, import.meta.url), 'utf8')));
  const ssh = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes', '-oForwardAgent=no',
    '-oForwardX11=no', '-oConnectTimeout=8', '-oServerAliveInterval=10', '-oServerAliveCountMax=3',
    ...(config.ssh_config ? ['-F', config.ssh_config] : []), '-l', config.user, '--', config.host,
    "exec node --input-type=module -e '" + runner.replaceAll("'", "'\\''") + "'"];

  async function invoke(request: { directory: string; timeout: number; operation: string; [key: string]: unknown },
    signal?: AbortSignal, output?: (text: string) => void) {
    if (lifecycle.signal) signal = signal ? AbortSignal.any([lifecycle.signal, signal]) : lifecycle.signal;
    signal?.throwIfAborted();
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((done, fail) => {
      const child = local ? spawn(process.execPath, ['--input-type=module', '-e', runner]) : spawn('ssh', ssh, { windowsHide: true });
      const abort = () => { child.stdin.destroy(); child.kill(); };
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => child.kill('SIGKILL'), (request.timeout + 12) * 1000);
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
      child.stdin.on('error', () => {}); // An early SSH failure is reported by close.
      child.once('error', error => {
        if (!signal?.aborted) lifecycle.unavailable?.(error);
        fail(error);
      });
      child.once('close', (code, ended) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (signal?.aborted) fail(signal.reason);
        else if (overflow || ended) {
          const error = new Error(overflow ? 'Development tool output exceeded its limit.' : 'Development command was interrupted.');
          if (!local && !overflow) lifecycle.unavailable?.(error);
          fail(error);
        } else done({ code: code ?? 1, stdout, stderr });
      });
      child.stdin.write(JSON.stringify({ ...request, user: config.user, localMachineId }) + '\n');
    });
    if (!local && result.code === 255) {
      // OpenSSH and Bash can both exit 255. A read-only probe distinguishes a lost
      // connection without repeating the command.
      if (request.operation === 'bash') await inspect(request.directory, signal);
      else {
        const error = new Error(result.stderr.trim() || 'The SSH connection closed.');
        lifecycle.unavailable?.(error);
        throw error;
      }
    }
    if (result.code === 254 && request.identity) {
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
    return result;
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
    const scope = createHash('sha256').update(JSON.stringify([local ? 'local' : 'ssh', config.host, config.user, project.id, project.identity])).digest('hex');
    return { ...project, scope };
  }
  const configured = Object.entries(config.projects ?? {});
  const bindings = await Promise.all(configured.map(async ([id, directory]) =>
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
    if (!bindings.some(item => item.id === project.id || item.directory === project.directory)) bindings.push(scoped(project));
  }
  async function openProject(name: string) {
    if (!developmentProjectName.test(name)) throw new RuntimeError(400, 'Choose a valid project name.');
    let project: RemoteProject;
    const directory = configured.find(([id]) => id === name)?.[1];
    if (directory) {
      project = { id: name, directory, identity: await inspect(directory) };
    } else {
      const target = posix.join(parent, name);
      const alias = configured.find(([, path]) => path === target)?.[0];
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
  const shell = defineExtension({ name: projectShellName, tools: [defineTool({
    ...bashDefinition,
    async execute({ command, working_dir, timeout = 60 }, api, ctx) {
      if (!command.trim() || command.includes('\0')) throw new Error('Supply a non-empty Bash command.');
      const { directory, identity } = binding(ctx);
      const result = await withWorkspaceToolTime(ctx, timeout * 1000, () => invoke({
        operation: 'bash', directory, identity, command, cwd: working_dir, timeout
      }, ctx.abortSignal, text => api.output(text)));
      return { isError: result.code !== 0, diagnostics: [{ code: 'exit_code', severity: result.code ? 'error' : 'info',
        message: `Project command exited with code ${result.code}.` }] };
    }
  })] });
  async function file(path: string, ctx: Context, content?: string) {
    const { directory, identity } = binding(ctx);
    const result = await invoke({ directory, identity, worker: fileWorker, operation: 'file', timeout: 20,
      file: { path: posix.relative(directory, posix.resolve(directory, path)), content } }, ctx.abortSignal);
    if (result.code) throw new Error(result.stderr.trim() || 'Development file operation failed.');
    const value = JSON.parse(result.stdout);
    if (value.error) throw value.code === 'not_found' ? new FileError('not_found', value.error) : new Error(value.error);
    return value;
  }
  // Keep Pi read-modify-write edits ordered within each project. A foreground build
  // can run concurrently with a log or health check from another chat.
  const queues = new Map<string, Promise<unknown>>();
  const coding = projectCoding({
    root: ctx => binding(ctx).directory,
    async exclusive(ctx, operation) {
      const key = binding(ctx).scope;
      const prior = queues.get(key) ?? Promise.resolve();
      const next = prior.catch(() => {}).then(() => { ctx.abortSignal?.throwIfAborted(); return operation(); });
      queues.set(key, next);
      try { return await next; } finally { if (queues.get(key) === next) queues.delete(key); }
    },
    async read(path, ctx) {
      const { data, size, mtimeMs } = await file(path, ctx);
      return { data: Buffer.from(data, 'base64'), size, mtimeMs };
    },
    async write(path, text, ctx) {
      const data = Buffer.from(text);
      if (data.length > 512 * 1024) throw new Error('The file exceeds the 512 KiB write limit.');
      await file(path, ctx, data.toString('base64'));
    }
  });
  return { shell, coding, scope: 'development', projects: bindings, openProject };
}
