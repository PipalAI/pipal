import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { FileError } from '@earendil-works/pi-durable/env';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { developmentProject, RuntimeError, withWorkspaceToolTime } from '@pipal/core';
import { developmentProjectName } from '@pipal/core/contracts';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { projectCoding } from './project-coding.ts';
import { projectShellName } from './extension-names.ts';

type Context = Parameters<ExecutionEnv['fileInfo']>[1];
export type DevelopmentConfig = { host: string; user: string; ssh_config?: string; projects_root?: string; projects?: Record<string, string> };
type RemoteProject = { id: string; directory: string; identity: string };

export async function createDevelopmentTools(config: DevelopmentConfig) {
  const [runner, fileWorker] = await Promise.all(['development-runner.mjs', 'project-files.mjs'].map(name =>
    readFile(new URL(name, import.meta.url), 'utf8')));
  const ssh = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes', '-oForwardAgent=no',
    '-oForwardX11=no', '-oConnectTimeout=8', '-oServerAliveInterval=10', '-oServerAliveCountMax=3',
    ...(config.ssh_config ? ['-F', config.ssh_config] : []), '-l', config.user, '--', config.host,
    "exec node --input-type=module -e '" + runner.replaceAll("'", "'\\''") + "'"];

  function invoke(request: { directory: string; timeout: number; operation: string; [key: string]: unknown },
    signal?: AbortSignal, output?: (text: string) => void) {
    signal?.throwIfAborted();
    return new Promise<{ code: number; stdout: string; stderr: string }>((done, fail) => {
      const child = spawn('ssh', ssh, { windowsHide: true });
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
      child.once('error', fail);
      child.once('close', (code, ended) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (signal?.aborted) fail(signal.reason);
        else if (overflow || ended) fail(new Error(overflow ? 'Development tool output exceeded its limit.' : 'Development command was interrupted.'));
        else done({ code: code ?? 1, stdout, stderr });
      });
      child.stdin.write(JSON.stringify({ ...request, user: config.user }) + '\n');
    });
  }

  const localMachine = await readFile('/etc/machine-id', 'utf8').catch(() => '');
  async function inspect(directory: string) {
    const result = await invoke({ operation: 'inspect', directory, timeout: 8 });
    if (result.code) throw new Error(`Cannot open development directory ${directory}: ${result.stderr.trim()}`);
    const { identity, machine, uid } = JSON.parse(result.stdout);
    if (typeof identity !== 'string' || !identity || (machine === localMachine.trim() && uid === process.getuid?.())) {
      throw new Error('Configure a development account separate from the Pipal service account.');
    }
    return identity;
  }
  function scoped(project: RemoteProject) {
    const scope = createHash('sha256').update(JSON.stringify(['ssh', config.host, config.user, project.id, project.identity])).digest('hex');
    return { ...project, scope };
  }
  const bindings = await Promise.all(Object.entries(config.projects ?? {}).map(async ([id, directory]) =>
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
    const other = bindings.find(item => item.directory === posix.join(parent, name) && item.id !== name);
    if (other) throw new RuntimeError(409, `This directory is already available as “${other.id}”.`);
    const result = await invoke({ ...catalog, operation: 'openProject', name });
    if (result.code) throw new RuntimeError(503, `Cannot open the development project: ${result.stderr.trim()}`);
    const project = JSON.parse(result.stdout);
    if (project.conflict) throw new RuntimeError(409, 'A file or symbolic link already uses this name. Choose another project name.');
    // Concurrent first sends can open the same directory while either SSH call is in flight.
    if (!bindings.some(item => item.id === name)) bindings.push(scoped(project));
  }
  function binding(ctx: Context) {
    const scope = ctx.value(developmentProject);
    const bound = bindings.find(item => item.scope === scope);
    if (!bound) throw new Error('Select a development project in a new chat.');
    return bound;
  }
  const shell = defineExtension({ name: projectShellName, tools: [defineTool({
    name: 'bash', description: 'Run Bash on the persistent Linux development account in the selected project. Network, package downloads and managed services are available. Use Docker or a user service for servers that must survive the command.',
    parameters: obj({ command: str({ minLength: 1 }), description: opt(str({ description: 'Short purpose for the transcript.' })),
      working_dir: opt(str({ description: 'Relative to the selected project, or an absolute directory inside it.' })),
      timeout: opt(int({ minimum: 1, maximum: 3600, description: 'Foreground command timeout in seconds. Defaults to 60.' })) }),
    replay: 'unsafe', outputLimits: { retain: 'tail' },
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
