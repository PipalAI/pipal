import { apiPath } from '../../../lib/api';

const endpoint = apiPath('extensions/shade/notes');

export async function request(path = '', { method = 'GET', payload, signal, keepalive = false } = {}) {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  let response;
  try {
    response = await fetch(endpoint + path, {
      method, body, signal,
      headers: body && { 'Content-Type': 'application/json' },
      // Browsers reject keepalive requests with bodies larger than 64 KiB.
      keepalive: keepalive && (!body || new TextEncoder().encode(body).length <= 64 * 1024)
    });
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw new Error('Could not reach Pipal.', { cause });
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    if (response.status === 404 && data?.error === 'Extension is disabled.') {
      throw Object.assign(new Error('Enable the Shade host module in Pipal to use notes.'), { status:404 });
    }
    const message = data?.error || (response.status === 401 ? 'Sign in to Pipal to access notes.'
      : 'Could not reach Shade notes. Check that the Shade host module is enabled.');
    throw Object.assign(new Error(message), { status: response.status, note: data?.note, missing: response.status === 404 && data?.error === 'Note not found.' });
  }
  return data;
}

const prefix = 'pipal.shade.' + import.meta.env.BASE_URL + '.notes.';
export function read(key, fallback = '') {
  try { return localStorage.getItem(prefix + key) ?? fallback; } catch { return fallback; }
}
export function remember(key, value) {
  try { localStorage.setItem(prefix + key, value); } catch { /* Preferences are optional. */ }
}
