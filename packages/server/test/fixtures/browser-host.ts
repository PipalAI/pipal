import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { createRuntime, type RuntimeOptions } from '@pipal/core';
import { createApp } from '../../src/app.ts';

export async function withBrowserHost(options: Omit<RuntimeOptions, 'dataDir'>, use: (host: { url: string; token: string }) => Promise<void>) {
  const webRoot = resolve('packages/web/build');
  const base = (await readFile(join(webRoot, 'pipal-base-path.txt'), 'utf8')).trim();
  const basePath = base.slice(0, -1);
  const dataDir = await mkdtemp(join(tmpdir(), 'pipal-browser-fixture-'));
  try {
    const runtime = await createRuntime({ ...options, dataDir });
    const server = createServer();
    const shutdown = new AbortController();
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const token = 'browser-fixture-token';
      const app = createApp({ origin, token, dataDir, webRoot, basePath, runtime, shutdown: shutdown.signal });
      server.on('request', getRequestListener(app.fetch));
      await use({ url: origin + base, token });
    } finally {
      shutdown.abort();
      server.close();
      server.closeAllConnections();
      await runtime.close();
    }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
}
