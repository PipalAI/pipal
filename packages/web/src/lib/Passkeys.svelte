<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnAbortService,
    type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON
  } from '@simplewebauthn/browser';
  import { api, ApiError } from './api';
  import { passkeyError } from './passkey';

  let { disabled, unauthorized }: { disabled: boolean; unauthorized: (error: ApiError) => void } = $props();
  let keys = $state<{ id: string; name: string }[]>();
  let name = $state('');
  let registration = $state.raw<PublicKeyCredentialCreationOptionsJSON>();
  let busy = $state(false);
  let error = $state('');
  let closed = false;
  const supported = window.isSecureContext && browserSupportsWebAuthn();

  onMount(() => { void load(); });
  onDestroy(() => {
    closed = true;
    if (busy) WebAuthnAbortService.cancelCeremony();
  });

  function report(problem: unknown) {
    if (closed) return;
    if (problem instanceof ApiError && problem.status === 401) unauthorized(problem);
    else error = passkeyError(problem);
  }

  async function load() {
    error = '';
    try { keys = await api('passkeys'); }
    catch (problem) { report(problem); }
  }

  async function confirm(change: { name: string } | { remove: string }) {
    busy = true;
    error = '';
    try {
      const optionsJSON = await api<PublicKeyCredentialRequestOptionsJSON>('passkeys/change/options', 'POST', change);
      if (closed) return;
      const response = await startAuthentication({ optionsJSON });
      const result = await api<{ options: PublicKeyCredentialCreationOptionsJSON } | { signedOut: boolean }>(
        'passkeys/change/verify', 'POST', response
      );
      if ('options' in result) registration = result.options;
      else if (result.signedOut) unauthorized(new ApiError(401, 'Passkey removed. Sign in with another passkey.'));
      else await load();
    } catch (problem) { report(problem); }
    finally { busy = false; }
  }

  async function add() {
    const optionsJSON = registration;
    if (!optionsJSON) return;
    registration = undefined;
    busy = true;
    error = '';
    try {
      const response = await startRegistration({ optionsJSON });
      await api('passkeys/add/verify', 'POST', response);
      name = '';
      await load();
    } catch (problem) { report(problem); }
    finally { busy = false; }
  }
</script>

<section aria-labelledby="passkeys-title" aria-busy={busy}>
  <h3 id="passkeys-title">Passkeys</h3>
  {#if keys}
    <ul>
      {#each keys as key (key.id)}
        <li>
          <span>{key.name}</span>
          <button type="button" aria-label={'Remove ' + key.name}
            disabled={disabled || busy || !!registration || keys.length <= 1 || !supported}
            onclick={() => confirm({ remove: key.id })}>Remove</button>
        </li>
      {/each}
    </ul>
    {#if !supported}
      <p>This browser cannot manage passkeys.</p>
    {:else if registration}
      <div class="actions">
        <button type="button" disabled={disabled || busy} onclick={add}>Create passkey</button>
        <button type="button" disabled={disabled || busy} onclick={() => { registration = undefined; }}>Cancel</button>
      </div>
    {:else}
      <form onsubmit={event => { event.preventDefault(); void confirm({ name: name.trim() }); }}>
        <label for="new-passkey-name">New passkey name</label>
        <div class="actions">
          <input id="new-passkey-name" bind:value={name} maxlength="80" autocomplete="off" disabled={disabled || busy} required />
          <button type="submit" disabled={disabled || busy || !name.trim()}>Add passkey</button>
        </div>
      </form>
    {/if}
    {#if keys.length === 1}<p>Add a backup passkey before removing this one.</p>{/if}
    {#if busy}<p role="status">Waiting for passkey…</p>{/if}
  {:else if error}
    <button type="button" disabled={disabled} onclick={load}>Retry</button>
  {:else}
    <p role="status">Loading passkeys…</p>
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</section>

<style>
  section { border-top:1px solid var(--line); padding:1rem 0; }
  h3 { margin:0 0 .55rem; font-size:.9rem; font-weight:550; }
  ul { margin:0 0 .7rem; padding:0; list-style:none; }
  li,.actions { display:flex; align-items:center; gap:.5rem; }
  li { justify-content:space-between; padding:.25rem 0; }
  li span { font-size:.82rem; overflow-wrap:anywhere; }
  button { flex:none; font-size:.8rem; }
  label { display:block; margin-bottom:.35rem; font-size:.8rem; }
  input { min-width:0; flex:1; padding:.45rem .55rem; }
  p { margin:.55rem 0 0; font-size:.78rem; color:var(--muted); }
  .error { color:var(--danger); }
</style>
