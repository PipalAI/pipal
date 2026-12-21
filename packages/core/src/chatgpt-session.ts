import { setTimeout as delay } from 'node:timers/promises';
import type { OAuthCredential } from '@earendil-works/pi-ai';

const issuer = 'https://auth.openai.com';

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
      if (!endpoint) {
        const response = await fetch(issuer + '/.well-known/openid-configuration', options);
        if (!response.ok) {
          await response.body?.cancel();
          if (response.status >= 500) continue;
          return false;
        }
        const info = await response.json();
        const url = URL.parse(info?.revocation_endpoint);
        if (info?.issuer !== issuer || url?.origin !== issuer || url.username || url.password || url.hash) return false;
        endpoint = url.href;
      }
      const result = await fetch(endpoint, { ...options, method: 'POST', body });
      await result.body?.cancel();
      if (result.status < 500) return result.status === 200;
    } catch { /* Retry transport failures without exposing any credential or provider response. */ }
  }
  return false;
}
