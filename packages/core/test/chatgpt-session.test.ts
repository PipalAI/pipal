import { afterEach, expect, it, vi } from 'vitest';
import { verifyChatGPT } from '../src/chatgpt-session.ts';
import { testIssuer } from './chatgpt-issuer.ts';

afterEach(() => { vi.unstubAllGlobals(); });

it('accepts only a signed ChatGPT identity for the issued client and this login', async () => {
  const { sign, discovery, keys } = await testIssuer();
  const signal = new AbortController().signal;
  const transport = vi.fn(async (url: string, options: RequestInit) => {
    expect(options.redirect).toBe('error');
    if (url === discovery.issuer + '/.well-known/openid-configuration') return Response.json(discovery);
    if (url === discovery.jwks_uri) return Response.json({ keys });
    throw new Error('Unexpected request.');
  });
  vi.stubGlobal('fetch', transport);
  const verify = (idToken: string) => verifyChatGPT({
    type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 60_000,
    nonce: 'expected', clientId: 'issued-client', idToken
  }, signal);
  const good = await sign({ nonce: 'expected' });
  expect(await verify(good)).toEqual({ clientId: 'issued-client', subject: 'account-subject', email: 'alice@example.org' });
  for (const mismatch of [
    { iss: 'https://example.org' }, { nonce: 'previous' }, { sub: '' }, { exp: 1 }, { exp: undefined },
    { aud: 'another-client' }, { azp: 'another-client' }
  ]) await expect(verify(await sign({ nonce: 'expected', ...mismatch }))).rejects.toThrow();
  await expect(verify(await (await testIssuer()).sign({ nonce: 'expected' }))).rejects.toThrow();
  transport.mockClear().mockResolvedValueOnce(Response.json({ ...discovery, jwks_uri: 'https://example.org/keys' }));
  await expect(verify(good)).rejects.toThrow();
  expect(transport).toHaveBeenCalledOnce();
});
