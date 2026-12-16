import { test as base, expect, type Locator } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';

export type Harness = { origin: string; url: string; token: string };

export const test = base.extend<{ apiKeyModel: string; disabledExtensions: string[]; harness: Harness; message: Locator }>({
  apiKeyModel: ['', {option:true}],
  disabledExtensions: [[], {option:true}],
  message: async ({ page }, use) => use(page.getByRole('textbox', { name: 'Message', exact: true })),
  harness: async ({apiKeyModel,disabledExtensions}, use) => {
    const basePath = (await readFile('packages/web/build/pipal-base-path.txt', 'utf8')).trim().slice(0, -1);
    const temp = await mkdtemp(join(tmpdir(),'pipal-browser-'));
    const probe = createServer();
    probe.listen(0,'127.0.0.1'); await once(probe,'listening');
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const config = join(temp,'config.toml');
    await writeFile(config, '[server]\nport = '+port+'\n[agent]\ninstructions = '+JSON.stringify(resolve('agents/chat.md'))
      + (disabledExtensions.length ? '\n[extensions]\ndisabled = '+JSON.stringify(disabledExtensions) : '')
      + (apiKeyModel ? '\n[runtime]\nopenai_model = '+JSON.stringify(apiKeyModel) : ''));
    const child = spawn(process.execPath,['packages/server/src/main.ts'],{
      env: {...process.env,PIPAL_CONFIG:config,OPENAI_API_KEY:'offline-browser-fixture'}, stdio:['ignore','ignore','pipe']
    });
    let diagnostics = '';
    child.stderr.setEncoding('utf8').on('data', text => { diagnostics = (diagnostics + text).slice(-4096); });
    const closed = once(child,'exit');
    const origin = 'http://127.0.0.1:'+port;
    const url = origin + basePath;
    try {
      await Promise.race([
        expect.poll(async () => (await fetch(url+'/healthz').catch(() => undefined))?.status).toBe(200),
        closed.then(([code, signal]) => { throw new Error(`Pipal exited before serving /healthz (${code ?? signal}). ${diagnostics}`); })
      ]);
      await use({origin,url,token:(await readFile(join(temp,'data/access-token'),'utf8')).trim()});
    } finally {
      child.kill('SIGTERM'); await closed; await rm(temp,{recursive:true,force:true});
    }
  }
});
