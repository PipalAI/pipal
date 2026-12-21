import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@earendil-works/chord/context';
import { defineTool } from '@earendil-works/pi-durable';
import { jsonToolResult } from './extensions.ts';
import { backgroundJobsDefinition, bashBackgroundDefinition, checkBashCommand, stopBackgroundJobDefinition } from './project-tool-definitions.ts';

const worker = fileURLToPath(new URL('../src/local-background-worker.mjs', import.meta.url));
const jobId = /^\d{13}-[0-9a-f]{16}$/;
const statusFile = 'status.json';
const stopFile = 'stop';
const terminal = new Set(['exited', 'stopped', 'timed-out', 'interrupted', 'failed']);

type Project = { directory: string; identity: string; scope: string };
type Launch = (request: {
  operation: 'background'; directory: string; identity: string; cwd?: string;
  timeout: number; command: string; job: { worker: string; directory: string; lifetime: number };
}, signal?: AbortSignal) => Promise<{ code: number; stderr: string }>;
type JobStatus = {
  id: string; state: string; updatedAt: number; description?: string; outputTail?: string; outputTruncated?: true;
  exitCode?: number | null; signal?: string | null; error?: string;
};

async function readStatus(directory: string): Promise<JobStatus | undefined> {
  try { return JSON.parse(await readFile(join(directory, statusFile), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function visible(status: JobStatus) {
  if (status.state === 'exited') return { outcome: status.exitCode === 0 && !status.signal ? 'succeeded' : 'failed', ...status };
  // A worker writes every second. Leave room for startup, a busy machine, and suspend/resume.
  return !terminal.has(status.state) && Date.now() - status.updatedAt > 15_000
    ? { ...status, state: 'lost' }
    : status;
}

function summary(status: JobStatus) {
  const { outputTail: _outputTail, outputTruncated: _truncated, ...details } = visible(status);
  return details;
}

export function localBackgroundJobTools(root: string, binding: (ctx: Context) => Project, launch: Launch) {
  function projectJobs(ctx: Context) { return join(root, binding(ctx).scope); }
  async function find(id: string, ctx: Context) {
    if (!jobId.test(id)) throw new Error('Supply a background job ID.');
    const directory = join(projectJobs(ctx), id);
    const status = await readStatus(directory);
    if (!status) throw new Error('No such background job in this project.');
    return { directory, status };
  }

  return [
    defineTool({
      ...bashBackgroundDefinition,
      async execute({ command, description, working_dir, timeout = 3600 }, _api, ctx) {
        checkBashCommand(command);
        const project = binding(ctx);
        const projectDirectory = join(root, project.scope);
        const now = Date.now();
        const id = `${now}-${randomBytes(8).toString('hex')}`;
        const directory = join(projectDirectory, id);
        const initial = { id, state: 'starting', updatedAt: now, description: description?.slice(0, 160) };
        await mkdir(projectDirectory, { recursive: true, mode: 0o700 });
        await mkdir(directory, { mode: 0o700 });
        const pending = join(directory, 'start.json');
        await writeFile(pending, JSON.stringify(initial), { flag: 'wx', mode: 0o600 });
        await rename(pending, join(directory, statusFile));
        // Keep the record if the launcher is interrupted and it is unclear whether the job started.
        const started = await launch({ operation: 'background', directory: project.directory, identity: project.identity,
          cwd: working_dir, timeout: 8, command, job: { worker, directory, lifetime: timeout } }, ctx.abortSignal);
        if (started.code) {
          await rm(directory, { recursive: true, force: true });
          throw new Error(started.stderr.trim() || 'Could not launch the background job.');
        }
        return jsonToolResult(summary(await readStatus(directory) ?? initial));
      }
    }),
    defineTool({
      ...backgroundJobsDefinition,
      async execute({ id }, _api, ctx) {
        if (id !== undefined) return jsonToolResult(visible((await find(id, ctx)).status));
        const root = projectJobs(ctx);
        const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        const recent = entries.filter(name => jobId.test(name)).sort().slice(-20).reverse();
        const jobs = await Promise.all(recent.map(name => readStatus(join(root, name))));
        return jsonToolResult({ jobs: jobs.flatMap(status => status ? [summary(status)] : []) });
      }
    }),
    defineTool({
      ...stopBackgroundJobDefinition,
      async execute({ id }, _api, ctx) {
        const { directory, status } = await find(id, ctx);
        if (terminal.has(status.state)) return jsonToolResult(summary(status));
        ctx.abortSignal?.throwIfAborted();
        // Only the supervising worker signals its command; stale PIDs cannot target another process.
        await writeFile(join(directory, stopFile), '', { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        // The worker may have finished while the stop request was being recorded.
        const latest = await readStatus(directory);
        if (latest && terminal.has(latest.state)) return jsonToolResult(summary(latest));
        return jsonToolResult({ id, stopRequested: true, final: false, verify: 'background_jobs' });
      }
    })
  ];
}
