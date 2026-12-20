<script lang="ts">
  import { onMount } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { version } from '../../../../package.json';
  import type { ProviderStatus } from './ChatGPTLogin.svelte';
  import { readDisabledExtensions, setExtensionEnabled } from './extension-preferences';
  import { extensionDetails } from './load-ui-extensions';
  import Icon from './Icon.svelte';
  import DeveloperWorkspace from './DeveloperWorkspace.svelte';
  import Passkeys from './Passkeys.svelte';

  const sections = ['Account', 'Workspace', 'Extensions'] as const;
  type Section = typeof sections[number];
  let { initialSection, installedExtensions, disabledAtLoad, extensionErrors, unsavedDrafts, reattachFiles, workspaceChanged, provider, busy, passkeyMode, openProvider, logout, close }: {
    initialSection: Section;
    installedExtensions: readonly string[];
    disabledAtLoad: ReadonlySet<string>;
    extensionErrors: string[];
    unsavedDrafts: boolean;
    reattachFiles: boolean;
    workspaceChanged: () => Promise<void>;
    provider: ProviderStatus;
    busy: boolean;
    passkeyMode: boolean;
    openProvider: () => void;
    logout: () => Promise<void>;
    close: () => void;
  } = $props();

  let dialog: HTMLDialogElement;
  const compact = new MediaQuery('(max-width: 760px)');
  let active = $derived(initialSection);
  let visitedWorkspace = $state(false);
  let signingOut = $state(false);
  let signOutError = $state('');
  let extensionError = $state('');
  let savedDisabled = $state.raw<ReadonlySet<string>>(new Set());
  let needsReload = $derived(installedExtensions.some(id => savedDisabled.has(id) !== disabledAtLoad.has(id)));

  function readPreferences() {
    savedDisabled = readDisabledExtensions(installedExtensions);
  }

  function select(section: Section) {
    active = section;
    if (section === 'Workspace') visitedWorkspace = true;
    dialog.querySelector<HTMLButtonElement>('#settings-tab-' + section)?.focus();
  }

  function navigate(event: KeyboardEvent, index: number) {
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = sections.length - 1;
    else if (event.key === (compact.current ? 'ArrowRight' : 'ArrowDown')) index++;
    else if (event.key === (compact.current ? 'ArrowLeft' : 'ArrowUp')) index--;
    else return;
    event.preventDefault();
    select(sections[(index + sections.length) % sections.length]);
  }

  onMount(() => { readPreferences(); dialog.showModal(); select(active); });

  function toggleExtension(id: string, input: HTMLInputElement) {
    try {
      setExtensionEnabled(id, input.checked);
      readPreferences();
      extensionError = '';
    } catch {
      input.checked = !savedDisabled.has(id);
      extensionError = 'Could not save extension settings in this browser.';
    }
  }

  async function signOut() {
    signingOut = true;
    signOutError = '';
    try { await logout(); }
    catch (e) { signOutError = e instanceof Error ? e.message : 'Could not sign out.'; }
    finally { signingOut = false; }
  }
</script>

<svelte:window onstorage={readPreferences} />
<dialog class="workspace-dialog settings" closedby="any" bind:this={dialog} aria-labelledby="settings-title" onclose={close}
  oncancel={event => { if (signingOut) event.preventDefault(); }}>
  <header>
    <h2 id="settings-title">Settings</h2>
    <button class="dialog-close" aria-label="Close settings" disabled={signingOut} onclick={() => dialog.close()}><Icon name="close" /></button>
  </header>
  <fieldset class="layout" disabled={signingOut}>
    <div role="tablist" aria-label="Settings sections" aria-orientation={compact.current ? 'horizontal' : 'vertical'}>
      {#each sections as section, index (section)}
        <button type="button" role="tab" id={'settings-tab-' + section} aria-controls={'settings-panel-' + section}
          aria-selected={active === section} tabindex={active === section ? 0 : -1}
          onclick={() => select(section)} onkeydown={event => navigate(event, index)}>{section}</button>
      {/each}
    </div>
    {#each sections as section (section)}
      <div role="tabpanel" id={'settings-panel-' + section} aria-labelledby={'settings-tab-' + section} hidden={active !== section}>
        {#if section === 'Account'}
          {#if provider.enabled}
            <div class="setting-row">
              <div><h3>ChatGPT connection</h3><span>{provider.connected ? 'Connected' : 'Not connected'}</span></div>
              <button aria-haspopup="dialog" onclick={openProvider}>{provider.connected ? 'Manage connection' : 'Connect ChatGPT'}</button>
            </div>
          {/if}
          {#if passkeyMode}<Passkeys />{/if}
          <div class="setting-row">
            <div><h3>Workspace session</h3><span>Pipal v{version}</span></div>
            <button disabled={busy} onclick={signOut}><Icon name="exit" /> {signingOut ? 'Signing out…' : 'Sign out'}</button>
          </div>
          {#if signOutError}<p class="error" role="alert">{signOutError}</p>{/if}
        {:else if section === 'Extensions'}
          <section class="extensions" aria-labelledby="extensions-title">
            <div class="extension-heading">
              <h3 id="extensions-title">Browser extensions</h3>
              <span>{installedExtensions.length - savedDisabled.size} of {installedExtensions.length} enabled</span>
            </div>
            <p class="trust"><strong>Only enable extensions you trust.</strong> They can read your chats, send messages and change settings. Disabling them won’t undo those changes.</p>
            {#each installedExtensions as id (id)}
              {const details = $derived(extensionDetails(id))}
              <label title={id}>
                <input type="checkbox" checked={!savedDisabled.has(id)}
                  aria-labelledby={'extension-name-' + id} aria-describedby={'extension-description-' + id}
                  onchange={event => toggleExtension(id, event.currentTarget)} />
                <span>
                  <strong id={'extension-name-' + id} class={{ identifier: details.name === id }}>{details.name}</strong>
                  <span id={'extension-description-' + id}>{details.description}</span>
                </span>
              </label>
            {/each}
            <p>Changes apply in this browser after you reload.</p>
            {#if needsReload}
              {#if unsavedDrafts}<p>This browser could not save all your drafts for reload.</p>{/if}
              {#if reattachFiles}<p>Reattach local files after reloading.</p>{/if}
              <button type="button" disabled={busy} onclick={() => window.location.reload()}>Reload to apply</button>
            {/if}
            {#if extensionErrors.length}
              <details><summary>Browser extension errors ({extensionErrors.length})</summary>
                <ul>{#each extensionErrors as message}<li>{message}</li>{/each}</ul>
              </details>
            {/if}
            {#if extensionError}<p class="error" role="alert">{extensionError}</p>{/if}
          </section>
        {:else if visitedWorkspace}
          <DeveloperWorkspace changed={workspaceChanged}/>
        {/if}
      </div>
    {/each}
  </fieldset>
</dialog>

<style>
  .settings { width:min(48rem,calc(100% - 2rem)); padding:0; overflow:hidden; }
  .settings[open] { display:flex; flex-direction:column; height:min(30rem,85dvh); }
  header,.setting-row { display:flex; align-items:center; justify-content:space-between; gap:.85rem; }
  header { padding:.7rem 1rem .7rem 1.2rem; border-bottom:1px solid var(--line); }
  h2 { font-size:1rem; font-weight:650; }
  .layout { display:grid; grid-template-columns:9.5rem minmax(0,1fr); flex:1; min-height:0; min-inline-size:0; margin:0; padding:0; border:0; }
  [role="tablist"] { display:flex; flex-direction:column; gap:.2rem; padding:.65rem .5rem; background:var(--sidebar); border-inline-end:1px solid var(--line); }
  [role="tab"] { text-align:start; border:0; border-inline-start:2px solid transparent; background:transparent; color:var(--muted); font-size:.85rem; }
  [role="tab"][aria-selected="true"] { background:var(--tint); color:var(--pipal-foreground); border-color:var(--pipal-accent); font-weight:600; }
  [role="tab"]:focus-visible { outline-offset:-2px; }
  [role="tabpanel"] { min-width:0; overflow:auto; overscroll-behavior:contain; padding:1.2rem 1.4rem; }
  .setting-row { flex-wrap:wrap; }
  .setting-row:not(:first-child) { border-top:1px solid var(--line); padding-top:1rem; }
  .setting-row:not(:last-child) { padding-bottom:1rem; }
  h3 { margin:0; font-size:.95rem; font-weight:600; }
  .setting-row span { display:block; margin-top:.2rem; color:var(--muted); font-size:.78rem; }
  .setting-row button { display:flex; align-items:center; gap:.4rem; font-size:.8rem; }
  .extension-heading { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:.2rem .5rem; }
  .extensions p,.extensions span { color:var(--muted); font-size:.78rem; line-height:1.45; text-wrap:pretty; }
  .extensions p { margin:.65rem 0 0; }
  .extensions .trust { margin:.4rem 0 .9rem; }
  .extensions strong { color:var(--pipal-foreground); font-weight:600; }
  .extensions label { display:flex; align-items:center; gap:.8rem; padding:.7rem .85rem; margin-top:.55rem;
    border:1px solid color-mix(in srgb,var(--pipal-foreground) 24%,transparent); border-radius:var(--radius); cursor:pointer; overflow-wrap:anywhere; }
  .extensions label:hover { background:var(--tint); border-color:var(--control-border); }
  .extensions label strong { display:block; margin-bottom:.15rem; font-size:.88rem; }
  .identifier::first-letter { text-transform:uppercase; }
  .extensions input { flex:none; width:1rem; height:1rem; margin:0; accent-color:var(--pipal-accent); }
  .extensions button { margin-top:.4rem; font-size:.8rem; }
  .extensions .error { color:var(--danger); }
  @media (max-width:760px) {
    .settings { width:100%; }
    .settings[open] { height:min(32rem,calc(100dvh - 2.5rem)); }
    .layout { grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(0,1fr); }
    [role="tablist"] { flex-direction:row; gap:0; padding:0 .5rem; border:0; border-bottom:1px solid var(--line); }
    [role="tab"] { flex:1; min-height:44px; text-align:center; padding:.5rem .2rem; border:0; border-bottom:2px solid transparent; }
    [role="tabpanel"] { padding:1rem 1.1rem calc(1rem + var(--dialog-bottom,0px)); }
  }
  @media (max-width:375px) { .extensions label { gap:.6rem; padding:.6rem; } }
</style>
