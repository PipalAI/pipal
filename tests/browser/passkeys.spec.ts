import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchServer, serverAddress } from './server.ts';

async function virtualAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true
    }
  });
  return () => cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
}

test('sets up, signs in, manages keys and recovers with host-issued codes', async ({ page, browser, isMobile }) => {
  const { port, origin, url } = await serverAddress('localhost');
  const dir = await mkdtemp(join(tmpdir(), 'pipal-passkey-browser-'));
  const api = url + '/api/v1';
  const config = join(dir, 'config.toml');
  const data = join(dir, 'data');
  const token = 't'.repeat(43);
  await mkdir(data, { mode: 0o700 });
  await writeFile(join(data, 'access-token'), token, { mode: 0o600 });
  await writeFile(config, '[server]\nauth = "passkey"\nport = ' + port + '\norigin = "' + origin
    + '"\n[agent]\ninstructions = ' + JSON.stringify(resolve('agents/chat.md')) + '\n[extensions]\nenabled = []');
  const start = (recovery = false) => launchServer(url, {
    PIPAL_CONFIG: config, PIPAL_PASSKEY_RECOVERY: recovery ? '1' : ''
  });
  const code = async (kind: 'setup' | 'recovery') => (await readFile(join(data, 'passkeys', kind + '-code'), 'utf8')).trim();
  async function createPasskey(page: Page, codeLabel: string, secret: string, name: string) {
    await page.getByLabel(codeLabel, { exact: true }).fill(secret);
    await page.getByLabel('Passkey name', { exact: true }).fill(name);
    await page.getByRole('button', { name: 'Create passkey' }).click();
    await expect.poll(async () => (await page.request.get(api + '/models')).status()).toBe(200);
  }
  async function signIn() {
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await expect.poll(async () => (await page.request.get(api + '/models')).status()).toBe(200);
  }
  async function settings() {
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    return page.getByRole('dialog', { name: 'Settings' });
  }

  let server = start();
  try {
    await server.ready;
    const original = await virtualAuthenticator(page);
    const setupCode = await code('setup');
    await page.goto(url);
    await expect(page.getByLabel('Access token')).toHaveCount(0);
    expect((await page.request.post(api + '/session', { headers: { Origin: origin }, data: { token } })).status()).toBe(401);
    await createPasskey(page, 'Setup code', setupCode, 'Original key');
    await expect(stat(join(data, 'passkeys/setup-code'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect((await settings()).getByRole('button', { name: 'Remove Original key' })).toBeDisabled();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await signIn();

    await server.stop();
    server = start();
    await server.ready;
    await page.goto(url);
    await signIn();
    const dialog = await settings();
    await dialog.getByLabel('New passkey name').fill('Backup key');
    await dialog.getByRole('button', { name: 'Add passkey' }).click();
    await expect(dialog.getByRole('button', { name: 'Create passkey' })).toBeVisible();
    await original();
    await virtualAuthenticator(page);
    await dialog.getByRole('button', { name: 'Create passkey' }).click();
    await expect(dialog.getByText('Backup key', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove Original key' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toBeVisible();
    expect((await page.request.get(api + '/models')).status()).toBe(401);
    await signIn();

    await server.stop();
    server = start(true);
    await server.ready;
    await page.goto(url);
    await signIn();
    const recoveryPage = await browser.newPage();
    try {
      await virtualAuthenticator(recoveryPage);
      await recoveryPage.goto(url);
      await recoveryPage.getByRole('button', { name: 'Recover with a code' }).click();
      await createPasskey(recoveryPage, 'Recovery code', await code('recovery'), 'Recovery key');
      expect((await page.request.get(api + '/models')).status()).toBe(401);
      const keys = await (await recoveryPage.request.get(api + '/passkeys')).json();
      expect(keys.map((key: { name: string }) => key.name)).toEqual(['Backup key', 'Recovery key']);
      await expect(stat(join(data, 'passkeys/recovery-code'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await recoveryPage.close(); }
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
