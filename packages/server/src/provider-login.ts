import { randomUUID } from 'node:crypto';
import { HTTPException } from 'hono/http-exception';
import { ChatGPTAccountMismatch, NoEligibleModels, type PipalRuntime } from '@pipal/core';
import { chatgptRedirect, parseChatGPTCallback } from '@pipal/core/chatgpt-callback';

const authorize = 'https://auth.openai.com/api/accounts/authorize';
const lifetime = 10 * 60_000;

interface Attempt {
  id: string;
  profile: number | null;
  owner: AbortSignal;
  cancel: AbortController;
  error?: string;
  prompt?: { url: URL; deliver?: (input: string) => void };
  done?: Promise<void>;
}

function endpointUrl(input: string, endpoint: string) {
  const url = URL.parse(input);
  if (url && url.origin + url.pathname === endpoint && !url.username && !url.password && !url.hash) return url;
}

function loginFailure(error: unknown, expired: boolean) {
  if (expired) return 'Sign-in expired. Start a new sign-in to retry.';
  if (error instanceof ChatGPTAccountMismatch) {
    return 'That account doesn’t match the saved connection. Choose a different account and retry.';
  }
  if (error instanceof Error && /\binvalid_grant\b/.test(error.message)) {
    return 'That sign-in code expired. Start a new sign-in with the saved connection.';
  }
  if (error instanceof NoEligibleModels) {
    return 'No eligible models match this Pi installation. Check the ChatGPT workspace or update Pi and retry.';
  }
  if (error instanceof Error && error.message.includes('Port 1455 is in use')) {
    return 'Port 1455 on the Pipal host is in use. Finish the other sign-in and retry.';
  }
  return 'Sign-in did not complete. Check account access and retry.';
}

// Pi owns PKCE, the loopback listener and token exchange. This host
// only relays the interactive prompts to the Pipal session which started them.
export function providerLogin(provider: Pick<PipalRuntime['chatgpt'], 'status' | 'login' | 'logout' | 'forget'>, shutdown?: AbortSignal) {
  let attempt: Attempt | undefined;
  let unlinking = false;

  function status(owner: AbortSignal) {
    const { enabled, connected, model, profiles, revoked } = provider.status();
    const base = { enabled, connected, model, profiles, revoked };
    if (!attempt || attempt.owner !== owner) return base;
    const { id, prompt, error } = attempt;
    const status = error ? 'failed' : prompt?.deliver ? 'ready' : 'pending';
    return { ...base, attempt: { id, status, url: prompt?.url.href, error } };
  }

  function own(owner: AbortSignal, id: string) {
    if (!attempt || attempt.owner !== owner || attempt.id !== id) {
      throw new HTTPException(404, { message: 'Sign-in attempt not found.' });
    }
    return attempt;
  }

  function start(owner: AbortSignal, profile?: number | null) {
    const account = status(owner);
    if (!account.enabled) throw new HTTPException(409, { message: 'This provider is managed by server configuration.' });
    if (shutdown?.aborted || owner.aborted) throw new HTTPException(409, { message: 'This session is closing.' });
    if (unlinking) throw new HTTPException(409, { message: 'Account disconnect is in progress.' });
    if (profile === undefined) profile = account.profiles?.[0]?.id ?? null;
    if (attempt && !attempt.error) {
      if (attempt.owner === owner && attempt.profile === profile) return account;
      throw new HTTPException(409, { message: 'Another sign-in is in progress.' });
    }
    if (account.connected) return account;
    if (profile != null && !account.profiles?.some(entry => entry.id === profile)) {
      throw new HTTPException(409, { message: 'This ChatGPT connection is no longer saved. Refresh and retry.' });
    }

    const cancel = new AbortController();
    const current: Attempt = { id: randomUUID(), profile, owner, cancel };
    attempt = current;
    const signals = [owner, cancel.signal, AbortSignal.timeout(lifetime)];
    if (shutdown) signals.push(shutdown);
    const signal = AbortSignal.any(signals);
    current.done = provider.login({
      signal,
      notify(event) {
        if (signal.aborted) return;
        if (event.type === 'progress') {
          current.prompt = undefined;
          return;
        }
        if (event.type !== 'auth_url') return;
        const url = endpointUrl(event.url, authorize);
        if (url?.searchParams.get('redirect_uri') === chatgptRedirect && url.searchParams.get('state')) {
          current.prompt = { ...current.prompt, url };
        }
      },
      async prompt(prompt) {
        const wait = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
        wait.throwIfAborted();
        if (prompt.type !== 'manual_code' || !current.prompt) throw new Error('Unexpected provider prompt.');
        const input = Promise.withResolvers<string>();
        const abort = () => input.reject(new Error('Sign-in prompt closed.'));
        current.prompt.deliver = input.resolve;
        wait.addEventListener('abort', abort, { once: true });
        try { return await input.promise; }
        finally {
          wait.removeEventListener('abort', abort);
          current.prompt = undefined;
        }
      }
    }, profile).then(() => { if (attempt === current) attempt = undefined; }).catch(error => {
      current.error = loginFailure(error, signal.aborted);
      current.prompt = undefined;
      if ((owner.aborted || cancel.signal.aborted || shutdown?.aborted) && attempt === current) attempt = undefined;
    });
    return status(owner);
  }

  function callback(owner: AbortSignal, id: string, input: string) {
    const current = own(owner, id);
    const prompt = current.prompt;
    if (!prompt?.deliver) {
      throw new HTTPException(409, { message: 'Sign-in is not waiting for a callback.' });
    }
    const result = parseChatGPTCallback(input, prompt.url.searchParams.get('state'), prompt.url.searchParams.get('client_id'));
    if ('error' in result) throw new HTTPException(400, { message: result.error });
    prompt.deliver(result.url.href);
    current.prompt = undefined;
    return status(owner);
  }

  async function cancel(owner: AbortSignal, id: string) {
    const current = own(owner, id);
    current.cancel.abort();
    await current.done;
    if (attempt === current) attempt = undefined;
  }

  async function unlink(owner: AbortSignal, profile?: number) {
    if (!provider.status().enabled) throw new HTTPException(409, { message: 'This provider is managed by server configuration.' });
    if (unlinking || (attempt && !attempt.error)) throw new HTTPException(409, { message: 'An account change is in progress.' });
    unlinking = true;
    let removed = true;
    try {
      if (profile === undefined) await provider.logout();
      else removed = await provider.forget(profile);
    }
    catch { throw new HTTPException(500, { message: 'Could not confirm local removal. Check storage on the Pipal host and review access in ChatGPT Settings.' }); }
    finally { unlinking = false; }
    if (!removed) throw new HTTPException(409, { message: 'This saved connection can’t be removed. Refresh status and retry.' });
    attempt = undefined;
    return status(owner);
  }

  async function close() {
    attempt?.cancel.abort();
    await attempt?.done;
    attempt = undefined;
  }
  return { status, start, callback, cancel, unlink, close };
}
