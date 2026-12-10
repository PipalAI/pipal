import { expect, it } from 'vitest';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { remoteTool, serveMcp } from './mcp-fixture.ts';

const exec = promisify(execFile);
const worker = join(import.meta.dirname, 'recovery-worker.ts');

async function recover(scenario: 'model' | 'routine' | 'tool' | 'delegate' | 'parallel' | 'external-write' | 'mcp' | 'background',
  sink?: { url: string; beforeKill?: () => Promise<void> }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pipal-recovery-'));
  const env = { ...process.env, ...(sink && { PIPAL_TEST_SINK: sink.url }) };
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
    await sink?.beforeKill?.();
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

it('resumes an independent delegated task after SIGKILL and delivers its answer to the parent once', () => recover('delegate'), 60_000);

it('recovers two parallel delegates after SIGKILL when their parent already finished', () => recover('parallel'), 60_000);

it.skipIf(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.() || !process.geteuid?.())(
  'reconnects to a local background job from another chat after SIGKILL', () => recover('background'), 60_000
);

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
    await recover('external-write', { url: `http://127.0.0.1:${port}` });
    expect(accepted).toEqual(['test delivery']);
  } finally {
    await new Promise<void>(resolve => sink.close(() => resolve()));
  }
}, 60_000);

it('records an interrupted MCP tool call after SIGKILL without sending the accepted request again', async () => {
  const server = await serveMcp({ holdFirstCall: true });
  const expected = [{ name: remoteTool, arguments: { topic: 'recovery' } }];
  try {
    await recover('mcp', {
      url: server.url + '/mcp',
      beforeKill: async () => {
        await expect.poll(() => server.calls, { timeout: 10_000 }).toEqual(expected);
      }
    });
    expect(server.calls).toEqual(expected);
  } finally {
    await server.close();
  }
}, 60_000);
