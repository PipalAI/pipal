import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createRuntime, NoEligibleModels } from '@pipal/core';
import { createApp } from '../src/app.ts';
import { testIssuer } from '../../core/test/chatgpt-issuer.ts';
import { providerLogin } from '../src/provider-login.ts';

const origin = 'https://pipal.example';
const api = origin + '/api/v1';
const provider = '/providers/openai';
const token = 'private-host-token';
const redirect = 'http://127.0.0.1:1455/auth/callback';

const access = 'fixture-access-token';
const refresh = 'fixture-refresh-secret';
const authCode = 'fixture-once-code';

const issuer = 'https://auth.openai.com';
const revoke = issuer + '/api/accounts/oauth/revoke';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'pipal-login-'));
  const shutdown = new AbortController();
  const idp = await testIssuer();
  const tokens = { idToken: '' };
  const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === 'https://auth.openai.com/.well-known/openid-configuration') {
      return Response.json({ ...idp.discovery, revocation_endpoint: idp.discovery.issuer + '/api/accounts/oauth/revoke' });
    }
    if (url.href === idp.discovery.issuer + '/api/accounts/oauth/revoke') return new Response();
    if (url.href === idp.discovery.jwks_uri) return Response.json({ keys: idp.keys });
    if (url.href === 'https://auth.openai.com/api/accounts/oauth/token') {
      expect(init?.redirect).toBe('error');
      const body = new URLSearchParams(init?.body as URLSearchParams);
      expect(body.get('code')).toBe(authCode);
      expect(body.get('client_id')).toBe('issued-client');
      expect(body.get('redirect_uri')).toBe(redirect);
      expect(body.get('code_verifier')?.length).toBeGreaterThan(32);
      return Response.json({ access_token: access, id_token: tokens.idToken, refresh_token: refresh, expires_in: 3600, scope: 'chatgpt.tokens.use.direct' });
    }
    if (url.origin + url.pathname === 'https://api.openai.com/v1/models') {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + access);
      return Response.json({ models: [{ visibility: 'list', slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol' }] });
    }
    throw new Error('Unexpected network call in OAuth fixture.');
  });
  const loopbackFetch = globalThis.fetch;
  vi.stubGlobal('fetch', transport);
  const runtime = await createRuntime({ dataDir: dir });
  const app = createApp({ dataDir: dir, origin, runtime, token, shutdown: shutdown.signal });
  const request = (cookie: string, method: string, path: string, data?: unknown, from = origin) => app.request(api + path, {
    method, headers: { Cookie: cookie, Origin: from, 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data)
  });
  const session = async () => (await request('', 'POST', '/session', { token })).headers.get('Set-Cookie')!.split(';')[0];
  onTestFinished(async () => {
    shutdown.abort();
    await app.closeProviderLogin();
    await runtime.close();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });
  const owner = await session();
  const other = await session();
  const state = async (who = owner) => (await request(who, 'GET', provider + '/status')).json();
  const unlink = () => request(owner, 'DELETE', provider + '/connection');
  async function start(data: object = {}) {
    const result = await request(owner, 'POST', provider + '/login', data);
    expect(result.status).toBe(202);
    const id = (await result.json()).attempt.id;
    await vi.waitFor(async () => expect((await state()).attempt.status).toBe('ready'));
    const url = new URL((await state()).attempt.url);
    const path = provider + '/login/' + id;
    const send = (callback: string) => request(owner, 'POST', path + '/callback', { callback });
    const local = new URL(redirect);
    local.searchParams.set('code', authCode);
    local.searchParams.set('state', url.searchParams.get('state')!);
    return { id, url, path, send, local };
  }
  async function connect() {
    const login = await start();
    tokens.idToken = await idp.sign({ nonce: login.url.searchParams.get('nonce') });
    login.local.searchParams.set('client_id', 'issued-client');
    expect((await login.send(login.local.href)).status).toBe(202);
    await vi.waitFor(async () => expect((await state()).connected).toBe(true));
    return login;
  }
  return { owner, other, state, request, start, connect, unlink, transport, loopbackFetch, idp, tokens };
}

it('relays Pi browser login to its initiating session and refreshes the provider catalog', async () => {
  const { owner, other, state, request, start, transport, idp, tokens } = await fixture();
  expect((await request('', 'GET', provider + '/status')).status).toBe(401);
  expect((await request(owner, 'POST', provider + '/login', {}, 'https://other.example')).status).toBe(403);
  expect(await state()).toMatchObject({ enabled: true, connected: false });
  expect(transport).not.toHaveBeenCalled();
  const { id, url, path, send } = await start();
  expect((await state(other)).attempt).toBeUndefined();
  expect((await request(other, 'POST', provider + '/login', {})).status).toBe(409);
  expect((await request(other, 'DELETE', path)).status).toBe(404);
  expect((await request(other, 'POST', path + '/callback', { callback: 'wrong-owner' })).status).toBe(404);
  expect((await (await request(owner, 'POST', provider + '/login', {})).json()).attempt.id).toBe(id);
  expect(url.origin + url.pathname).toBe('https://auth.openai.com/api/accounts/authorize');
  const stateValue = url.searchParams.get('state')!;
  tokens.idToken = await idp.sign({ nonce: url.searchParams.get('nonce') });
  expect(stateValue).toBeTruthy();
  expect(url.searchParams.get('agent_name_hint')).toBe('Pipal');
  expect(url.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct');
  const valid = redirect + '?code=' + authCode + '&state=' + stateValue + '&client_id=issued-client';
  for (const invalid of [authCode, redirect + '?code=' + authCode, valid.replace(stateValue, 'other'),
    valid.replace(redirect, origin + '/ai/auth/callback'), valid + '&error=access_denied',
    valid + '&state=' + stateValue, valid + '&client_id=duplicate', valid + '&code=duplicate', valid + '#fragment']) {
    expect((await send(invalid)).status).toBe(400);
  }
  expect(transport).not.toHaveBeenCalled();
  expect((await send(valid.replace('issued-client', 'dynamic_agent_client'))).status).toBe(400);
  expect((await send(redirect + '?code=' + authCode + '&state=' + stateValue)).status).toBe(400);
  expect((await send(valid)).status).toBe(202);
  await vi.waitFor(async () => expect((await state()).connected).toBe(true));
  expect((await state()).attempt).toBeUndefined();
  const models = await (await request(owner, 'GET', '/models')).json();
  expect(models).toContainEqual(expect.objectContaining({ id: 'openai/gpt-6.2-sol' }));
  expect((await state()).profiles).toEqual([{ id: 1, email: 'alice@example.org' }]);
  const visible = JSON.stringify({ models, status: await state() });
  for (const secret of [refresh, authCode, access, 'issued-client', 'account-subject', tokens.idToken, token]) expect(visible).not.toContain(secret);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000);
  try {
    const reply = Promise.withResolvers<Response>();
    transport.mockReturnValueOnce(reply.promise);
    const catalog = async () => (await request(owner, 'GET', '/models')).json();
    expect(await catalog()).toEqual(models);
    reply.resolve(Response.json({ models: [
      { visibility: 'list', slug: 'gpt-5.5', supported_reasoning_levels: ['low', 'unknown'] }
    ] }));
    await nextTurn();
    expect(await catalog()).toMatchObject([{ id: 'faux/faux-1' }, { id: 'openai/gpt-5.5', thinkingLevels: ['low'] }]);
    expect((await state()).model).toBe('openai/gpt-5.5');
  } finally { clock.mockRestore(); }
});

it('retries a temporary sign-out failure and verifies the form for the issued client', async () => {
  const { owner, request, state, connect, transport, unlink } = await fixture();
  await connect();
  const discovery = () => Response.json({ issuer, revocation_endpoint: revoke });
  expect((await request(owner, 'DELETE', provider + '/connection', undefined, 'https://other.example')).status).toBe(403);
  transport.mockClear().mockResolvedValueOnce(discovery()).mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response());
  const disconnected = await unlink();
  expect(disconnected.status).toBe(200);
  expect(await disconnected.json()).toMatchObject({ connected: false, revoked: true });
  expect(transport).toHaveBeenCalledTimes(3);
  expect(transport).toHaveBeenNthCalledWith(1, issuer + '/.well-known/openid-configuration',
    expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }));
  for (const [url, init] of transport.mock.calls.slice(1)) {
    expect(url).toBe(revoke);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
    expect(Object.fromEntries(new URLSearchParams(init?.body as URLSearchParams))).toEqual({
      token: refresh, token_type_hint: 'refresh_token', client_id: 'issued-client'
    });
  }
  expect(await state()).toMatchObject({ connected: false, revoked: true });
});

it('reconnects a saved registration over loopback and retains a warning across repeated disconnects', async () => {
  const { owner, request, state, connect, unlink, transport, start, loopbackFetch, idp, tokens } = await fixture();
  const { url, id } = await connect();
  await unlink();
  expect((await state()).profiles).toEqual([{ id: 1, email: 'alice@example.org' }]);
  expect((await request(owner, 'POST', provider + '/login', { profile: 99 })).status).toBe(409);
  expect((await request(owner, 'POST', provider + '/login', { profile: 0 })).status).toBe(400);
  const { url: nextUrl, id: nextId, send, local } = await start({ profile: 1 });
  expect(nextId).not.toBe(id);
  const same = await request(owner, 'POST', provider + '/login', {});
  expect((await same.json()).attempt.id).toBe(nextId);
  expect((await request(owner, 'POST', provider + '/login', { profile: null })).status).toBe(409);
  const forget = () => request(owner, 'DELETE', provider + '/profiles/1');
  expect((await forget()).status).toBe(409);
  expect(nextUrl.searchParams.get('client_id')).toBe('issued-client');
  expect(nextUrl.searchParams.get('agent_name_hint')).toBeNull();
  expect(nextUrl.searchParams.get('login_hint')).toBe('alice@example.org');
  expect(nextUrl.searchParams.get('ext_agent_host_id')).toBe(url.searchParams.get('ext_agent_host_id'));
  for (const field of ['state', 'nonce', 'code_challenge']) {
    expect(nextUrl.searchParams.get(field)).not.toBe(url.searchParams.get(field));
  }
  tokens.idToken = await idp.sign({ nonce: nextUrl.searchParams.get('nonce') });
  local.searchParams.set('client_id', 'different-client');
  expect((await loopbackFetch(local)).status).toBe(400);
  expect((await send(local.href)).status).toBe(400);
  local.searchParams.delete('client_id');
  expect((await loopbackFetch(local, { redirect: 'error' })).status).toBe(200);
  await vi.waitFor(async () => expect((await state()).connected).toBe(true));
  expect((await state()).revoked).toBeUndefined();
  expect((await forget()).status).toBe(409);
  transport.mockClear().mockResolvedValueOnce(Response.json({ issuer, revocation_endpoint: 'https://example.org/revoke' }));
  expect(await (await unlink()).json()).toMatchObject({ connected: false, revoked: false });
  expect(await state()).toMatchObject({ connected: false, revoked: false });
  expect(await (await unlink()).json()).toMatchObject({ connected: false, revoked: false });
  expect(transport).toHaveBeenCalledOnce();
});

it.each(['nonce', 'subject'])('rejects a different %s and revokes the unused session before discovery', async field => {
  const { state, connect, unlink, start, transport, tokens, idp } = await fixture();
  await connect();
  await unlink();
  const { send, local, url } = await start();
  if (field === 'subject') tokens.idToken = await idp.sign({ nonce: url.searchParams.get('nonce'), sub: 'another-user' });
  transport.mockClear();
  expect((await send(local.href)).status).toBe(202);
  await vi.waitFor(async () => expect((await state()).attempt.status).toBe('failed'));
  if (field === 'subject') expect((await state()).attempt.error).toContain('doesn’t match');
  expect((await state()).connected).toBe(false);
  expect(transport.mock.calls.map(([input]) => String(input))).toEqual([
    issuer + '/api/accounts/oauth/token', issuer + '/.well-known/openid-configuration', idp.discovery.jwks_uri,
    issuer + '/.well-known/openid-configuration', revoke
  ]);
  expect(JSON.stringify(await state())).not.toContain(tokens.idToken);
});

it('keeps an issued registration after an expired code and can forget it without authorizing', async () => {
  const { state, request, owner, start, transport } = await fixture();
  const { send, local } = await start();
  local.searchParams.set('client_id', 'issued-client');
  transport.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
  await send(local.href);
  await vi.waitFor(async () => expect((await state()).attempt.status).toBe('failed'));
  expect((await state()).attempt.error).toContain('expired');
  const retry = await start();
  expect(retry.url.searchParams.get('client_id')).toBe('issued-client');
  await request(owner, 'DELETE', retry.path);
  const registration = await start({ profile: null });
  expect(registration.url.searchParams.get('client_id')).toBe('dynamic_agent_client');
  expect(registration.url.searchParams.get('login_hint')).toBeNull();
  await request(owner, 'DELETE', registration.path);
  const forget = () => request(owner, 'DELETE', provider + '/profiles/1');
  expect((await (await forget()).json()).profiles).toBeUndefined();
  expect((await forget()).status).toBe(409);
});

it('releases the login prompt after ending the initiating session', async () => {
  const { owner, other, start, state, request } = await fixture();
  await start();
  await request(owner, 'DELETE', '/session');
  await vi.waitFor(async () => expect((await request(other, 'POST', provider + '/login', {})).status).toBe(202));
  const afterLogout = await state(other);
  expect((await request(other, 'DELETE', provider + '/login/' + afterLogout.attempt.id)).status).toBe(200);
  expect((await state(other)).attempt).toBeUndefined();
});

it('reports safe failures, cancels blocked prompts and protects managed accounts', async () => {
  const secret = 'provider-token-error-with-secret';
  let enabled = false;
  const logout = vi.fn();
  const methods: Parameters<typeof providerLogin>[0] = {
    status: () => ({ enabled, connected: false, model: '', profiles: undefined, revoked: undefined }), logout, forget: vi.fn(),
    async login() { throw new Error(secret); }
  };
  const shutdown = new AbortController();
  const owner = new AbortController().signal;
  const manager = providerLogin(methods, shutdown.signal);
  expect(manager.status(owner)).toMatchObject({ enabled: false });
  expect(() => manager.start(owner)).toThrow(/server configuration/);
  await expect(manager.unlink(owner)).rejects.toThrow(/server configuration/);
  expect(logout).not.toHaveBeenCalled();
  enabled = true;
  manager.start(owner);
  await vi.waitFor(() => expect(manager.status(owner)).toMatchObject({ attempt: { status: 'failed' } }));
  expect(JSON.stringify(manager.status(owner))).not.toContain(secret);
  for (const [error, expected] of [
    [new Error('Port 1455 is in use: ' + secret), /Port 1455/],
    [new NoEligibleModels(secret), /No eligible models/]
  ] as const) {
    methods.login = async () => { throw error; };
    manager.start(owner);
    await vi.waitFor(() => expect(manager.status(owner)).toMatchObject({ attempt: { status: 'failed', error: expect.stringMatching(expected) } }));
    expect(JSON.stringify(manager.status(owner))).not.toContain(secret);
  }
  methods.login = async interaction => {
    interaction.notify({ type: 'auth_url', url: 'https://auth.openai.com/api/accounts/authorize?redirect_uri=' + encodeURIComponent(redirect) + '&state=expected' });
    await interaction.prompt({ type: 'manual_code', message: '' });
  };
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  try {
    manager.start(owner);
    expect(timeout).toHaveBeenCalledWith(600_000);
    deadline.abort();
    await vi.waitFor(() => expect(manager.status(owner)).toMatchObject({ attempt: { status: 'failed', error: expect.stringMatching(/expired/) } }));
  } finally { timeout.mockRestore(); }
  manager.start(owner);
  expect(manager.status(owner)).toMatchObject({ attempt: { status: 'ready' } });
  shutdown.abort();
  await manager.close();
  expect(manager.status(owner)).not.toHaveProperty('attempt');
});
