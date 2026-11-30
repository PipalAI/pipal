<script lang="ts">
  import { onMount } from 'svelte';
  import {
    browserSupportsWebAuthn, startAuthentication, startRegistration,
    type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON
  } from '@simplewebauthn/browser';
  import Mark from './Mark.svelte';
  import { api } from './api';
  import { passkeyError, type AccessMode } from './passkey';

  let { login, unlocked, error }: {
    login: (token: string) => Promise<void>;
    unlocked: () => Promise<void>;
    error: string;
  } = $props();
  let access = $state<AccessMode>();
  let token = $state('');
  let code = $state('');
  let name = $state('');
  let recovery = $state(false);
  let busy = $state(false);
  let problem = $state('');

  async function loadAccess() {
    problem = '';
    try { access = await api<AccessMode>('access'); }
    catch { problem = 'Could not load sign-in options.'; }
  }
  onMount(() => { void loadAccess(); });

  async function unlock(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    try { await login(token); } finally { busy = false; }
  }

  async function usePasskey(enrollment = false) {
    busy = true;
    problem = '';
    const path = enrollment ? 'session/passkey/enroll/' : 'session/passkey/';
    try {
      const response = enrollment
        ? await startRegistration({ optionsJSON: await api<PublicKeyCredentialCreationOptionsJSON>(path + 'options', 'POST', { code: code.trim(), name }) })
        : await startAuthentication({ optionsJSON: await api<PublicKeyCredentialRequestOptionsJSON>(path + 'options', 'POST', {}) });
      await api(path + 'verify', 'POST', response);
      code = '';
      await unlocked();
    } catch (error) { problem = passkeyError(error); }
    finally { busy = false; }
  }
</script>
<main class="access">
  <div class="mast"><Mark size={48} /><div><strong>Pipal</strong><small>A minimal, durable AI harness.</small></div></div>
  <div class="unlock">
    <h1>Open your workspace</h1>
    {#if access?.mode === 'token'}
      <form onsubmit={unlock}>
        <p>Enter the access token from your Pipal server.</p>
        <label for="token">Access token</label>
        <input id="token" type="password" bind:value={token} autocomplete="current-password" required spellcheck="false" />
        {#if error}<p class="error" role="alert">{error}</p>{/if}
        <button class="primary" disabled={busy || !token.trim()}>{busy ? 'Opening…' : 'Open workspace'} <span aria-hidden="true">→</span></button>
        <div class="token-help">Find <code>access-token</code> in your server’s data directory.</div>
      </form>
    {:else if access?.mode === 'passkey'}
      {#if !window.isSecureContext || !browserSupportsWebAuthn()}
        <p>Open Pipal in a browser that supports passkeys at the configured HTTPS address or localhost.</p>
      {:else if access.setup || recovery}
        <form onsubmit={event => { event.preventDefault(); void usePasskey(true); }}>
          <p>Enter the {recovery ? 'recovery' : 'setup'} code from your Pipal host. It expires after ten minutes.</p>
          <label for="passkey-code">{recovery ? 'Recovery code' : 'Setup code'}</label>
          <input id="passkey-code" type="password" bind:value={code} autocomplete="off" required spellcheck="false" disabled={busy} />
          <label for="first-passkey-name">Passkey name</label>
          <input id="first-passkey-name" bind:value={name} placeholder="e.g. Personal laptop" maxlength="80" autocomplete="off" required disabled={busy} />
          <button class="primary" disabled={busy || !code.trim() || !name.trim()}>
            {busy ? 'Waiting for passkey…' : 'Create passkey'} <span aria-hidden="true">→</span>
          </button>
        </form>
        {#if recovery}
          <button disabled={busy} onclick={() => { recovery = false; code = ''; problem = ''; }}>Back to passkey sign-in</button>
        {/if}
      {:else}
        <button class="primary" disabled={busy} onclick={() => usePasskey()}>
          {busy ? 'Waiting for passkey…' : 'Sign in with a passkey'} <span aria-hidden="true">→</span>
        </button>
        {#if access.recovery}
          <button disabled={busy} onclick={() => { recovery = true; problem = ''; }}>Recover with a code</button>
        {/if}
      {/if}
      {#if problem || error}<p class="error" role="alert">{problem || error}</p>{/if}
    {:else if problem}
      <p class="error" role="alert">{problem}</p>
      <button onclick={loadAccess}>Retry</button>
    {:else}
      <p role="status">Loading sign-in options…</p>
    {/if}
  </div>
</main>
