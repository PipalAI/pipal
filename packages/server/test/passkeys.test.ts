import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { createRuntime, type PipalRuntime } from '@pipal/core';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { openPasskeyStore, type PasskeyStore } from '../src/passkey-store.ts';

vi.mock('@simplewebauthn/server', async importOriginal => ({
  ...await importOriginal<typeof import('@simplewebauthn/server')>(),
  verifyAuthenticationResponse: vi.fn(),
  verifyRegistrationResponse: vi.fn()
}));

const origin = 'https://pipal.example';
const enrollment = '/session/passkey/enroll/';
let dir: string;
let runtime: PipalRuntime | undefined;
let store: PasskeyStore | undefined;

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pipal-passkeys-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(verifyRegistrationResponse).mockReset();
  store?.close();
  await runtime?.close();
  store = undefined;
  runtime = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function setup() {
  runtime = await createRuntime({ dataDir: dir });
  store = await openPasskeyStore(dir, origin);
  const app = createApp({ runtime, origin, dataDir: dir, passkeys: store });
  const code = (await readFile(join(dir, 'passkeys/setup-code'), 'utf8')).trim();
  const post = (path: string, data: unknown, cookie = '', from = origin) => app.request(origin + '/api/v1' + path, {
    method: 'POST', body: JSON.stringify(data),
    headers: { Cookie: cookie, Origin: from, 'Content-Type': 'application/json' }
  });
  return { code, post };
}

function registration(id: string) {
  return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: 'YQ', attestationObject: 'YQ' } };
}

it('requires a valid passkey origin when opting in', async () => {
  const path = join(dir, 'config.toml');
  for (const value of ['', 'origin="https://127.0.0.1"', 'origin="https://[::1]"']) {
    await writeFile(path, '[server]\nauth="passkey"\n' + value);
    await expect(loadConfig(path)).rejects.toThrow('Passkeys require server.origin');
  }
  await writeFile(path, '[server]\nauth="passkey"\norigin="http://localhost:8080"');
  await expect(loadConfig(path)).resolves.toMatchObject({ authMode: 'passkey', origin: 'http://localhost:8080' });
});

it('scopes setup to the configured origin and browser cookie, and expires outstanding challenges and codes', async () => {
  const { code, post } = await setup();
  const payload = { code, name: 'Primary' };
  expect((await post(enrollment + 'options', payload, '', 'https://other.example')).status).toBe(403);
  expect((await post(enrollment + 'options', { ...payload, code: 'z'.repeat(43) })).status).toBe(403);
  const options = await post(enrollment + 'options', payload);
  expect(options.status).toBe(200);
  const header = options.headers.get('Set-Cookie')!;
  expect(header).toMatch(/HttpOnly/i);
  expect(header).toMatch(/Secure/i);
  expect(header).toMatch(/SameSite=Strict/i);
  const cookie = header.split(';')[0];
  const response = registration('YQ');
  expect((await post(enrollment + 'verify', response)).status).toBe(403);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 121_000);
  expect((await post(enrollment + 'verify', response, cookie)).status).toBe(403);
  expect(verifyRegistrationResponse).not.toHaveBeenCalled();
  clock.mockReturnValue(now + 601_000);
  expect((await post(enrollment + 'options', payload)).status).toBe(403);
});

it('lets only one concurrent verification claim a setup code', async () => {
  const { code, post } = await setup();
  const bothStarted = Promise.withResolvers<void>();
  let attempts = 0;
  vi.mocked(verifyRegistrationResponse).mockImplementation(async options => {
    if (++attempts === 2) bothStarted.resolve();
    await bothStarted.promise;
    return {
      verified: true,
      registrationInfo: {
        fmt: 'none', aaguid: '', credential: { id: options.response.id, publicKey: new Uint8Array([1]), counter: 0 },
        credentialType: 'public-key', attestationObject: new Uint8Array(), userVerified: true,
        credentialDeviceType: 'singleDevice', credentialBackedUp: false, origin
      }
    };
  });
  const enroll = async (id: string) => {
    const options = await post(enrollment + 'options', { code, name: id });
    expect(options.status).toBe(200);
    return post(enrollment + 'verify', registration(id), options.headers.get('Set-Cookie')!.split(';')[0]);
  };
  const results = await Promise.all([enroll('YQ'), enroll('Yg')]);
  expect(results.map(result => result.status).sort()).toEqual([200, 403]);
  expect(store!.count()).toBe(1);
  expect((await post(enrollment + 'options', { code, name: 'Another' })).status).toBe(403);
});

it('checks base64url and forwards only declared registration fields', async () => {
  const { code, post } = await setup();
  expect((await post(enrollment + 'options', { code, name: '  ' })).status).toBe(400);
  const options = await post(enrollment + 'options', { code, name: `  ${'x'.repeat(80)}  ` });
  expect(options.status).toBe(200);
  const cookie = options.headers.get('Set-Cookie')!.split(';')[0];
  expect((await post(enrollment + 'verify', registration('Y'), cookie)).status).toBe(400);
  const input = registration('YQ');
  vi.mocked(verifyRegistrationResponse).mockResolvedValue({ verified: false });
  expect((await post(enrollment + 'verify', {
    ...input, extra: true, clientExtensionResults: { credProps: { rk: true } },
    response: { ...input.response, transports: ['internal'] }
  }, cookie)).status).toBe(403);
  expect(verifyRegistrationResponse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ response: input }));
});

it('binds sign-in to a signed, expiring cookie and consumes successful challenges once, even with a zero counter', async () => {
  const { post } = await setup();
  const id = 'YQ';
  store!.add({ name: 'Primary', id, publicKey: new Uint8Array([1]), counter: 0 });
  const response = { ...registration(id), response: { clientDataJSON: 'YQ', authenticatorData: 'YQ', signature: 'YQ',
    userHandle: Buffer.from(store!.userID).toString('base64url') } };
  vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
    verified: true, authenticationInfo: { credentialID: id, newCounter: 0, credentialDeviceType: 'singleDevice',
      credentialBackedUp: false, userVerified: true, origin, rpID: store!.rpID }
  });
  const begin = async () => {
    const options = await post('/session/passkey/options', {});
    return { cookie: options.headers.get('set-cookie')!.split(';')[0], challenge: (await options.json()).challenge };
  };
  const first = await begin();
  const second = await begin();
  const verify = (cookie: string) => post('/session/passkey/verify', response, cookie);
  expect((await verify(first.cookie + 'x')).status).toBe(403);
  const results = await Promise.all([verify(first.cookie), verify(first.cookie)]);
  expect(results.map(res => res.status).sort()).toEqual([200, 403]);
  expect(verifyAuthenticationResponse).toHaveBeenCalledWith(expect.objectContaining({ expectedChallenge: first.challenge }));
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
  expect((await verify(second.cookie)).status).toBe(403);
});
