import { setTimeout as delay } from 'node:timers/promises';
import type { OAuthCredential } from '@earendil-works/pi-ai';

const issuer = 'https://auth.openai.com';

async function discover(field: 'jwks_uri' | 'revocation_endpoint', options: RequestInit) {
  const response = await fetch(issuer + '/.well-known/openid-configuration', options);
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status >= 500) throw new Error('ChatGPT discovery unavailable.');
    return;
  }
  const info = await response.json();
  const url = URL.parse(info?.[field]);
  if (info?.issuer === issuer && url?.origin === issuer && !url.username && !url.password && !url.hash) return url.href;
}

// Only the OpenAI sign-in path needs the ID token verifier.
export async function verifyChatGPT(grant: OAuthCredential, signal: AbortSignal) {
  const { clientId, idToken, nonce } = grant;
  const invalid = new Error('Could not verify the ChatGPT account.');
  if (typeof clientId !== 'string' || !clientId || clientId === 'dynamic_agent_client' ||
      typeof idToken !== 'string' || typeof nonce !== 'string' || !nonce) throw invalid;
  const options = { redirect: 'error' as const, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) };
  const endpoint = await discover('jwks_uri', options);
  if (!endpoint) throw invalid;
  const [{ createLocalJWKSet }, { jwtVerify }, response] = await Promise.all([
    import('jose/jwks/local'), import('jose/jwt/verify'), fetch(endpoint, options)
  ]);
  if (!response.ok) {
    await response.body?.cancel();
    throw invalid;
  }
  const { payload } = await jwtVerify(idToken, createLocalJWKSet(await response.json()), {
    issuer, audience: clientId, algorithms: ['RS256'], clockTolerance: 5, requiredClaims: ['exp', 'iat', 'sub']
  });
  if (payload.nonce !== nonce || typeof payload.sub !== 'string' || !payload.sub.trim() ||
      (payload.azp !== undefined && payload.azp !== clientId)) throw invalid;
  return { clientId, subject: payload.sub, email: typeof payload.email === 'string' ? payload.email : undefined };
}

export async function revokeChatGPT(credential: OAuthCredential, signal = AbortSignal.timeout(8000)) {
  const { clientId, refresh } = credential;
  if (typeof clientId !== 'string' || !clientId.trim()) return false;
  const body = new URLSearchParams({ token: refresh, token_type_hint: 'refresh_token', client_id: clientId });
  let endpoint: string | undefined;
  for (const wait of [0, 250, 1000]) {
    if (signal.aborted) break;
    try {
      if (wait) await delay(wait, undefined, { signal });
      const options = { redirect: 'error' as const, signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) };
      endpoint ??= await discover('revocation_endpoint', options);
      if (!endpoint) return false;
      const result = await fetch(endpoint, { ...options, method: 'POST', body });
      await result.body?.cancel();
      if (result.status < 500) return result.status === 200;
    } catch { /* Retry transport failures without exposing any credential or provider response. */ }
  }
  return false;
}
