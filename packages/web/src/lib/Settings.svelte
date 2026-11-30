<script lang="ts">
  import { onMount } from 'svelte';
  import { version } from '../../../../package.json';
  import type { ProviderStatus } from './ChatGPTLogin.svelte';
  import type { ApiError } from './api';
  import { readDisabledExtensions, setExtensionEnabled } from './extension-preferences';
  import Icon from './Icon.svelte';
  import Passkeys from './Passkeys.svelte';

  let { installedExtensions, disabledAtLoad, extensionErrors, unsavedDrafts, reattachFiles, provider, busy, passkeyMode, unauthorized, openProvider, logout, close }: {
    installedExtensions: readonly string[];
    disabledAtLoad: ReadonlySet<string>;
    extensionErrors: string[];
    unsavedDrafts: boolean;
    reattachFiles: boolean;
    provider: ProviderStatus;
    busy: boolean;
    passkeyMode: boolean;
    unauthorized: (error: ApiError) => void;
    openProvider: () => void;
    logout: () => Promise<void>;
    close: () => void;
  } = $props();

  let dialog: HTMLDialogElement;
  let signingOut = $state(false);
  let error = $state('');
  let savedDisabled = $state.raw<ReadonlySet<string>>(new Set());
  let needsReload = $derived(installedExtensions.some(id => savedDisabled.has(id) !== disabledAtLoad.has(id)));

  function readPreferences() {
    savedDisabled = readDisabledExtensions(installedExtensions);
  }

  onMount(() => { readPreferences(); dialog.showModal(); });

  function toggleExtension(id: string, input: HTMLInputElement) {
    try {
      setExtensionEnabled(id, input.checked);
      readPreferences();
      error = '';
    } catch {
      input.checked = !savedDisabled.has(id);
      error = 'Could not save extension settings in this browser.';
    }
  }

  async function signOut() {
    signingOut = true;
    error = '';
    try { await logout(); }
    catch (e) { error = e instanceof Error ? e.message : 'Could not sign out.'; }
    finally { signingOut = false; }
  }
</script>

<svelte:window onstorage={readPreferences} />
<dialog class="workspace-dialog settings" closedby="any" bind:this={dialog} aria-labelledby="settings-title" onclose={close}
  oncancel={event => { if (signingOut) event.preventDefault(); }}>
  <div class="title-row">
    <h2 id="settings-title">Settings</h2>
    <button class="dialog-close" aria-label="Close settings" disabled={signingOut} onclick={() => dialog.close()}><Icon name="close" /></button>
  </div>
  {#if provider.enabled}
    <div class="setting-row">
      <div><h3>ChatGPT connection</h3><span>{provider.connected ? 'Connected' : 'Not connected'}</span></div>
      <button aria-haspopup="dialog" disabled={signingOut} onclick={openProvider}>{provider.connected ? 'Manage connection' : 'Connect ChatGPT'}</button>
    </div>
  {/if}
  {#if passkeyMode}<Passkeys disabled={signingOut} {unauthorized} />{/if}
  <section class="extensions" aria-labelledby="extensions-title">
    <h3 id="extensions-title">Browser extensions</h3>
    <p>Changes apply in this browser when you reload the workspace.</p>
    {#each installedExtensions as id (id)}
      <label>
        <span>{id}</span>
        <input type="checkbox" checked={!savedDisabled.has(id)} disabled={signingOut}
          onchange={event => toggleExtension(id, event.currentTarget)} />
      </label>
    {/each}
    {#if needsReload}
      {#if unsavedDrafts}<p>This browser could not save all your drafts for reload.</p>{/if}
      {#if reattachFiles}<p>Reattach local files after reloading.</p>{/if}
      <button type="button" disabled={busy || signingOut} onclick={() => window.location.reload()}>Reload to apply</button>
    {/if}
  </section>
  <div class="setting-row">
    <div><h3>Workspace session</h3><span>Pipal v{version}</span></div>
    <button disabled={busy || signingOut} onclick={signOut}><Icon name="exit" /> {signingOut ? 'Signing out…' : 'Sign out'}</button>
  </div>
  {#if extensionErrors.length}
    <details><summary>Browser extension errors ({extensionErrors.length})</summary>
      <ul>{#each extensionErrors as message}<li>{message}</li>{/each}</ul>
    </details>
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</dialog>

<style>
  .settings { padding:0 1.2rem var(--dialog-bottom,0px); }
  .title-row,.setting-row { display:flex; align-items:center; justify-content:space-between; gap:.85rem; }
  .title-row { padding:.85rem 0; }
  h2 { font-size:.9rem; font-weight:700; }
  .setting-row { border-top:1px solid var(--line); padding:1rem 0; }
  h3 { margin:0; font-size:.9rem; font-weight:550; }
  .setting-row span { display:block; margin-top:.2rem; color:var(--muted); font-size:.78rem; }
  .setting-row button { display:flex; align-items:center; gap:.4rem; font-size:.8rem; }
  .extensions { border-top:1px solid var(--line); padding:1rem 0; }
  .extensions p { margin:.25rem 0 .5rem; color:var(--muted); font-size:.78rem; }
  .extensions label { display:flex; align-items:center; justify-content:space-between; gap:.85rem; min-height:2.25rem; font-size:.84rem; cursor:pointer; }
  .extensions label span { overflow-wrap:anywhere; }
  .extensions input { flex:none; width:1rem; height:1rem; margin:0; accent-color:var(--pipal-accent); }
  .extensions button { margin-top:.4rem; font-size:.8rem; }
  @media (pointer:coarse) { .extensions label { min-height:44px; } }
</style>
