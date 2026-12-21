import { expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';

export async function serverAddress(host = '127.0.0.1') {
  const base = (await readFile('packages/web/build/pipal-base-path.txt', 'utf8')).trim().slice(0, -1);
  await using probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as AddressInfo).port;
  const origin = 'http://' + host + ':' + port;
  return { port, origin, url: origin + base };
}

export function launchServer(url: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ['packages/server/src/main.ts'], {
    env: { ...process.env, ...env, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', text => { diagnostics = (diagnostics + text).slice(-4096); });
  const closed = once(child, 'close');
  async function check() {
    const signal = AbortSignal.timeout(5_000);
    const lines = createInterface({ input: child.stdout });
    for await (const [line] of on(lines, 'line', { signal })) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message?.event !== 'ready' || message.url !== url + '/') continue;
      expect((await fetch(url + '/healthz', { signal })).status).toBe(200);
      return;
    }
  }
  return {
    ready: Promise.race([
      check(),
      closed.then(([code, signal]) => { throw new Error(`Pipal exited during startup (${code ?? signal}). ${diagnostics}`); })
    ]),
    async stop() { child.kill('SIGTERM'); await closed; }
  };
}
