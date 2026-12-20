import { test as base, type Locator } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchServer, serverAddress } from './server.ts';

export type Harness = { origin: string; url: string; token: string };

export const test = base.extend<{ apiKeyModel: string; extensions: string; harness: Harness; message: Locator }>({
  apiKeyModel: ['', {option:true}],
  extensions: ['', {option:true}],
  message: async ({ page }, use) => use(page.getByRole('textbox', { name: 'Message', exact: true })),
  harness: async ({apiKeyModel,extensions}, use) => {
    const { port, origin, url } = await serverAddress();
    const temp = await mkdtemp(join(tmpdir(),'pipal-browser-'));
    const config = join(temp,'config.toml');
    await writeFile(config, '[server]\nport = '+port+'\n[agent]\ninstructions = '+JSON.stringify(resolve('agents/chat.md'))
      + (extensions ? '\n[extensions]\n' + extensions : '')
      + (apiKeyModel ? '\n[runtime]\nopenai_model = '+JSON.stringify(apiKeyModel) : ''));
    const server = launchServer(url, { PIPAL_CONFIG: config, OPENAI_API_KEY: 'offline-browser-fixture' });
    try {
      await server.ready;
      await use({origin,url,token:(await readFile(join(temp,'data/access-token'),'utf8')).trim()});
    } finally {
      await server.stop(); await rm(temp,{recursive:true,force:true});
    }
  }
});
