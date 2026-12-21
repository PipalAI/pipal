import { test as base, type Locator } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchServer, serverAddress } from './server.ts';

export type Harness = { origin: string; url: string; token: string };

export const test = base.extend<{ runtime: string; extensions: string; harness: Harness; message: Locator }>({
  runtime: ['', {option:true}],
  extensions: ['', {option:true}],
  message: async ({ page }, use) => use(page.getByRole('textbox', { name: 'Message', exact: true })),
  // Set up before the browser context so its event streams close before the host drains.
  harness: [async ({runtime,extensions}, use) => {
    const { port, origin, url } = await serverAddress();
    const temp = await mkdtemp(join(tmpdir(),'pipal-browser-'));
    const config = join(temp,'config.toml');
    await writeFile(config, '[server]\nport = '+port+'\n[agent]\ninstructions = '+JSON.stringify(resolve('agents/chat.md'))
      + (extensions ? '\n[extensions]\n' + extensions : '')
      + (runtime ? '\n[runtime]\n'+runtime : ''));
    const server = launchServer(url, { PIPAL_CONFIG: config, OPENAI_API_KEY: 'offline-browser-fixture', OPENCODE_API_KEY: 'offline-browser-fixture' });
    try {
      await server.ready;
      await use({origin,url,token:(await readFile(join(temp,'data/access-token'),'utf8')).trim()});
    } finally {
      await server.stop(); await rm(temp,{recursive:true,force:true});
    }
  }, { auto: true }]
});
