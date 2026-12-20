import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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
  const basePath = (await readFile('packages/web/build/pipal-base-path.txt', 'utf8')).trim().slice(0, -1);
  const dir = await mkdtemp(join(tmpdir(), 'pipal-passkey-browser-'));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const origin = 'http://localhost:' + port;
  const url = origin + basePath;
  const api = url + '/api/v1';
  const config = join(dir, 'config.toml');
  const data = join(dir, 'data');
  const token = 't'.repeat(43);
  await mkdir(data, { mode: 0o700 });
  await writeFile(join(data, 'access-token'), token, { mode: 0o600 });
  await writeFile(config, '[server]\nauth = "passkey"\nport = ' + port + '\norigin = "' + origin
    + '"\n[agent]\ninstructions = ' + JSON.stringify(resolve('agents/chat.md')) + '\n[extensions]\nenabled = []');
  let child: ChildProcess | undefined;
  let closed: Promise<unknown[]> | undefined;
  async function start(recovery = false) {
    child = spawn(process.execPath, ['packages/server/dist/server.mjs'], {
      env: { ...process.env, PIPAL_CONFIG: config, PIPAL_PASSKEY_RECOVERY: recovery ? '1' : '' },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let diagnostics = '';
    child.stderr!.setEncoding('utf8').on('data', text => { diagnostics = (diagnostics + text).slice(-4096); });
    closed = once(child, 'exit');
    await Promise.race([
      expect.poll(async () => (await fetch(url + '/healthz').catch(() => undefined))?.status).toBe(200),
      closed.then(([code, signal]) => { throw new Error(`Pipal exited during startup (${code ?? signal}). ${diagnostics}`); })
    ]);
  }
  async function stop() {
    child?.kill('SIGTERM');
    await closed;
    child = undefined;
  }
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

  try {
    await start();
    const original = await virtualAuthenticator(page);
    const setupCode = await code('setup');
    await page.goto(url);
    await expect(page.getByLabel('Access token')).toHaveCount(0);
    expect((await page.request.post(api + '/session', { headers: { Origin: origin }, data: { token } })).status()).toBe(401);
    await createPasskey(page, 'Setup code', setupCode, 'Original key');
    await expect(readFile(join(data, 'passkeys/setup-code'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect((await settings()).getByRole('button', { name: 'Remove Original key' })).toBeDisabled();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await signIn();

    await stop();
    await start();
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

    await stop();
    await start(true);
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
      await expect(readFile(join(data, 'passkeys/recovery-code'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await recoveryPage.close(); }
  } finally {
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
});
