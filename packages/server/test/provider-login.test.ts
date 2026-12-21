import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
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

it('relays Pi browser login to its initiating session and refreshes the provider catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pipal-login-'));
  const shutdown = new AbortController();
  const idp = await testIssuer();
  let idToken = '';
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
      return Response.json({ access_token: access, id_token: idToken, refresh_token: refresh, expires_in: 3600, scope: 'chatgpt.tokens.use.direct' });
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
  try {
    const owner = await session();
    const other = await session();
    const state = async (who = owner) => (await request(who, 'GET', provider + '/status')).json();
    expect((await request('', 'GET', provider + '/status')).status).toBe(401);
    expect((await request(owner, 'POST', provider + '/login', {}, 'https://other.example')).status).toBe(403);
    expect(await state()).toMatchObject({ enabled: true, connected: false });
    expect(transport).not.toHaveBeenCalled();

    const login = await request(owner, 'POST', provider + '/login', {});
    expect(login.status).toBe(202);
    const id = (await login.json()).attempt.id;
    await vi.waitFor(async () => expect((await state()).attempt.status).toBe('ready'));
    expect((await state(other)).attempt).toBeUndefined();
    expect((await request(other, 'POST', provider + '/login', {})).status).toBe(409);
    const path = provider + '/login/' + id;
    expect((await request(other, 'DELETE', path)).status).toBe(404);
    expect((await request(other, 'POST', path + '/callback', { callback: 'wrong-owner' })).status).toBe(404);
    expect((await (await request(owner, 'POST', provider + '/login', {})).json()).attempt.id).toBe(id);
    const url = new URL((await state()).attempt.url);
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/api/accounts/authorize');
    const stateValue = url.searchParams.get('state')!;
    idToken = await idp.sign({ nonce: url.searchParams.get('nonce') });
    expect(stateValue).toBeTruthy();
    expect(url.searchParams.get('agent_name_hint')).toBe('Pipal');
    expect(url.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct');
    const send = (callback: string) => request(owner, 'POST', path + '/callback', { callback });
    const valid = redirect + '?code=' + authCode + '&state=' + stateValue + '&client_id=issued-client';
    for (const invalid of [authCode, redirect + '?code=' + authCode, valid.replace(stateValue, 'other'),
      valid.replace(redirect, origin + '/ai/auth/callback'), valid + '&error=access_denied',
      valid + '&state=' + stateValue, valid + '&client_id=duplicate', valid + '&code=duplicate', valid + '#fragment']) {
      expect((await send(invalid)).status).toBe(400);
    }
    expect(transport).not.toHaveBeenCalled();
    expect((await send(redirect + '?code=' + authCode + '&state=' + stateValue)).status).toBe(400);
    expect((await send(valid)).status).toBe(202);
    await vi.waitFor(async () => expect((await state()).connected).toBe(true));
    expect((await state()).attempt).toBeUndefined();
    const models = await (await request(owner, 'GET', '/models')).json();
    expect(models).toContainEqual(expect.objectContaining({ id: 'openai/gpt-6.2-sol' }));
    const visible = JSON.stringify({ models, status: await state() });
    for (const secret of [refresh, authCode, access, 'issued-client', 'account-subject', idToken, token]) expect(visible).not.toContain(secret);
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
    const issuer = 'https://auth.openai.com';
    const revoke = issuer + '/api/accounts/oauth/revoke';
    const discovery = () => Response.json({ issuer, revocation_endpoint: revoke });
    const unlink = () => request(owner, 'DELETE', provider + '/connection');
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

    const nextId = (await (await request(owner, 'POST', provider + '/login', {})).json()).attempt.id;
    expect(nextId).not.toBe(id);
    await vi.waitFor(async () => expect((await state()).attempt.status).toBe('ready'));
    const local = new URL(redirect);
    local.searchParams.set('code', authCode);
    const nextUrl = new URL((await state()).attempt.url);
    idToken = await idp.sign({ nonce: nextUrl.searchParams.get('nonce') });
    local.searchParams.set('state', nextUrl.searchParams.get('state')!);
    local.searchParams.set('client_id', 'issued-client');
    expect((await loopbackFetch(local, { redirect: 'error' })).status).toBe(200);
    await vi.waitFor(async () => expect((await state()).connected).toBe(true));
    expect((await state()).revoked).toBeUndefined();
    transport.mockClear().mockResolvedValueOnce(Response.json({ issuer, revocation_endpoint: 'https://example.org/revoke' }));
    expect(await (await unlink()).json()).toMatchObject({ connected: false, revoked: false });
    expect(await state()).toMatchObject({ connected: false, revoked: false });
    expect(await (await unlink()).json()).toMatchObject({ connected: false, revoked: false });
    expect(transport).toHaveBeenCalledOnce();

    // A correctly signed identity from the previous login must never activate this one.
    transport.mockClear();
    await request(owner, 'POST', provider + '/login', {});
    await vi.waitFor(async () => expect((await state()).attempt.status).toBe('ready'));
    local.searchParams.set('state', new URL((await state()).attempt.url).searchParams.get('state')!);
    await loopbackFetch(local);
    await vi.waitFor(async () => expect((await state()).attempt.status).toBe('failed'));
    expect((await state()).connected).toBe(false);
    expect(transport.mock.calls.map(([input]) => String(input))).toEqual([
      issuer + '/api/accounts/oauth/token', issuer + '/.well-known/openid-configuration', idp.discovery.jwks_uri,
      issuer + '/.well-known/openid-configuration', revoke
    ]);
    expect(JSON.stringify(await state())).not.toContain(idToken);
    await request(owner, 'POST', provider + '/login', {});
    await vi.waitFor(async () => expect((await state()).attempt.status).toBe('ready'));
    await request(owner, 'DELETE', '/session');
    await vi.waitFor(async () => expect((await request(other, 'POST', provider + '/login', {})).status).toBe(202));
    const afterLogout = await state(other);
    expect((await request(other, 'DELETE', provider + '/login/' + afterLogout.attempt.id)).status).toBe(200);
    expect((await state(other)).attempt).toBeUndefined();
  } finally {
    shutdown.abort();
    await app.closeProviderLogin();
    await runtime.close();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});

it('reports safe failures, cancels blocked prompts and protects managed accounts', async () => {
  const secret = 'provider-token-error-with-secret';
  let enabled = false;
  const logout = vi.fn();
  const methods: Parameters<typeof providerLogin>[0] = {
    status: () => ({ enabled, connected: false, model: '', revoked: undefined }), logout,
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
