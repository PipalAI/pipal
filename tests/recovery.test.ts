import { expect, it } from 'vitest';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const worker = join(import.meta.dirname, 'recovery-worker.ts');

async function recover(scenario: 'model' | 'routine' | 'tool' | 'delegate' | 'external-write', sinkUrl?: string) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pipal-recovery-'));
  const env = { ...process.env, PIPAL_TEST_SINK: sinkUrl };
  const child = fork(worker, ['start', scenario, dataDir], {
    env, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const exit = once(child, 'exit');
  try {
    const ready = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(20_000) }).then(([message]) => message as {
        conversationId: string; submissionId: string; childId?: string;
      }),
      exit.then(([code, signal]) => { throw new Error(`Worker exited before the crash point (${code ?? signal}).`); })
    ]);
    if (scenario === 'tool') {
      await exec(process.execPath, [worker, 'contend', scenario, dataDir], { timeout: 10_000 });
    }
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exit).toEqual([null, 'SIGKILL']);
    await exec(process.execPath, [
      worker, 'resume', scenario, dataDir, ready.conversationId, ready.submissionId, ...(ready.childId ? [ready.childId] : [])
    ], { env, timeout: 25_000, killSignal: 'SIGKILL' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exit;
    }
    await rm(dataDir, { recursive: true, force: true });
  }
}

it('restarts an interrupted model call and deduplicates concurrent and post-restart retries', () => recover('model'), 60_000);

it('recovers a scheduled prompt after SIGKILL during its reply without dispatching it twice', () => recover('routine'), 60_000);

it('excludes a competing process and resumes a tool from its persisted checkpoint after SIGKILL', () => recover('tool'), 60_000);

it('resumes a delegated specialist after SIGKILL and delivers its answer to the parent once', () => recover('delegate'), 60_000);

it('reports an interrupted external write without repeating the accepted request after SIGKILL', async () => {
  const accepted: string[] = [];
  const sink = createServer(async (req, res) => {
    req.setEncoding('utf8');
    let body = '';
    for await (const chunk of req) body += chunk;
    accepted.push(body);
    res.writeHead(201).end();
  });
  sink.listen(0, '127.0.0.1');
  try {
    await once(sink, 'listening');
    const { port } = sink.address() as AddressInfo;
    await recover('external-write', `http://127.0.0.1:${port}`);
    expect(accepted).toEqual(['test delivery']);
  } finally {
    await new Promise<void>(resolve => sink.close(() => resolve()));
  }
}, 60_000);
