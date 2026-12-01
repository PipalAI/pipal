<script lang="ts">
  import { onMount } from 'svelte';
  import { sameWorkspaceSelection, workspaceLocationLabels, type WorkspaceLocation, type WorkspaceSettings } from '@pipal/core/contracts';
  import { api, ApiError } from './api';
  import { workspaceSettingsKey } from './workspace-choice';

  let { disabled, unauthorized, changed }: {
    disabled: boolean;
    unauthorized: (error: ApiError) => void;
    changed: () => Promise<void>;
  } = $props();

  let saved = $state.raw<WorkspaceSettings>();
  let enabled = $state<WorkspaceLocation[]>([]);
  let defaultLocation = $state<WorkspaceLocation | null>(null);
  let busy = $state(false);
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  let dirty = $derived(saved && !sameWorkspaceSelection(saved, { enabled, defaultLocation }));
  let retry = $derived(saved?.locations.some(item => enabled.includes(item.id) && item.error));

  function apply(settings: WorkspaceSettings) {
    saved = settings;
    enabled = [...settings.enabled];
    defaultLocation = settings.defaultLocation;
  }
  function report(problem: unknown) {
    if (problem instanceof ApiError && problem.status === 401) unauthorized(problem);
    else if (problem instanceof ApiError && problem.status === 404) {
      saved = undefined;
      feedback = { role: 'alert', text: 'Workspace settings are unavailable on this server. Update or restart the Pipal server for this address, then retry.' };
    }
    else feedback = { role: 'alert', text: problem instanceof Error ? problem.message : 'Could not load workspace settings.' };
  }
  async function readSaved() {
    apply(await api<WorkspaceSettings>('settings/workspace'));
  }
  async function load() {
    busy = true;
    feedback = undefined;
    try { await readSaved(); }
    catch (problem) { report(problem); }
    finally { busy = false; }
  }
  onMount(() => { void load(); });

  function toggle(id: WorkspaceLocation, allowed: boolean) {
    enabled = allowed ? [...enabled, id] : enabled.filter(item => item !== id);
    if (!defaultLocation || !enabled.includes(defaultLocation)) defaultLocation = enabled[0] ?? null;
    feedback = undefined;
  }
  async function save() {
    if (!saved || busy) return;
    busy = true;
    feedback = undefined;
    try {
      apply(await api<WorkspaceSettings>('settings/workspace', 'PUT', { revision: saved.revision, enabled, defaultLocation }));
      await changed();
      feedback = { role: 'status', text: 'Workspace settings saved.' };
    } catch (problem) {
      if (problem instanceof ApiError) {
        apply(saved);
        if (problem.status === 409) {
          try { await readSaved(); await changed(); }
          catch (refreshError) { report(refreshError); return; }
        }
      }
      report(problem);
    } finally { busy = false; }
  }
</script>

<svelte:window onstorage={event => {
  if (event.key === workspaceSettingsKey && !dirty && !busy) void load();
}} />
<section aria-labelledby="developer-workspace-title" aria-busy={busy}>
  <h3 id="developer-workspace-title">Developer workspace</h3>
  {#if saved}
    <fieldset disabled={disabled || busy}>
      <legend>Allowed locations</legend>
      {#each saved.locations as item (item.id)}
        <div class="location">
          <label>
            <input type="checkbox" aria-describedby={'workspace-' + item.id} checked={enabled.includes(item.id)}
              disabled={!!item.setup && !enabled.includes(item.id)} onchange={event => toggle(item.id, event.currentTarget.checked)}>
            {workspaceLocationLabels[item.id]}
          </label>
          <div id={'workspace-' + item.id} class="metadata">
            {#if item.host || item.account}<p>{[item.account, item.host].filter(Boolean).join('@')}</p>{/if}
            {#if item.directory}<p>Projects · <code>{item.directory}</code></p>{/if}
            {#if item.id === 'local'}
              <p>Commands run as {item.account || 'the Pipal service user'} and can read this account’s files, including chats and the saved model login.</p>
            {/if}
            {#if item.setup}
              <details><summary>{item.id === 'ssh' ? 'Set up SSH' : 'Setup instructions'}</summary><p>{item.setup}</p></details>
            {/if}
            {#if item.error}<p class="error">Unavailable · {item.error}</p>{/if}
          </div>
        </div>
      {/each}
      <div class="default">
        {#if enabled.length > 1}
          <label for="default-location">Default for new chats</label>
          <select id="default-location" bind:value={defaultLocation} onchange={() => feedback = undefined}>
            {#each enabled as id (id)}<option value={id}>{workspaceLocationLabels[id]}</option>{/each}
          </select>
        {:else}
          <span>Default for new chats</span><strong>{defaultLocation ? workspaceLocationLabels[defaultLocation] : 'Off'}</strong>
        {/if}
      </div>
      <button type="button" disabled={!dirty && !retry} onclick={save}>{busy ? 'Checking…' : !dirty && retry ? 'Retry connection' : 'Save changes'}</button>
    </fieldset>
  {:else if busy}<p role="status">Loading workspace settings…</p>
  {:else}<button type="button" disabled={disabled} onclick={load}>Retry workspace settings</button>{/if}
  {#if feedback}<p class:error={feedback.role === 'alert'} role={feedback.role}>{feedback.text}</p>{/if}
</section>

<style>
  h3 { margin:0 0 .8rem; font-size:.95rem; font-weight:600; }
  fieldset { padding:0; margin:0; border:0; min-width:0; }
  legend, .default { font-size:.78rem; color:var(--muted); }
  .location { margin:.45rem 0 .7rem; }
  .location label { display:flex; align-items:center; gap:.55rem; cursor:pointer; font-size:.84rem; font-weight:550; min-height:1.75rem; }
  input { margin:0; width:1rem; height:1rem; accent-color:var(--pipal-accent); }
  .metadata { margin-left:1.55rem; }
  p, details { color:var(--muted); font-size:.78rem; margin:.2rem 0 0; overflow-wrap:anywhere; }
  details summary { cursor:pointer; color:var(--pipal-accent); }
  .error { color:var(--danger); }
  .default { display:flex; justify-content:space-between; align-items:center; gap:.5rem; margin:.85rem 0 .6rem; }
  strong { color:var(--pipal-foreground); font-weight:550; }
  button, select { font-size:.8rem; }
  @media (pointer:coarse) { .location label { min-height:44px; } }
</style>
