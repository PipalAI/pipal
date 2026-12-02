<script lang="ts">
  import { onMount } from 'svelte';
  import { sameWorkspaceSelection, workspaceLocationLabels, type WorkspaceLocation, type WorkspaceSettings } from '@pipal/core/contracts';
  import { api, ApiError } from './api';
  import { dockerShellHint, workspaceSettingsKey } from './workspace-choice';

  let { disabled, unauthorized, changed }: {
    disabled: boolean;
    unauthorized: (error: ApiError) => void;
    changed: () => Promise<void>;
  } = $props();

  let saved = $state.raw<WorkspaceSettings>();
  let enabled = $derived(saved?.enabled ?? []);
  let defaultLocation = $derived(saved?.defaultLocation ?? null);
  let defaultYolo = $derived(saved?.defaultYolo ?? false);
  let busy = $state(false);
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  let changedYolo = $derived(defaultYolo !== (saved?.defaultYolo ?? false));
  let dirty = $derived(saved && (changedYolo || !sameWorkspaceSelection(saved, { enabled, defaultLocation })));
  let retry = $derived(saved?.locations.some(item => enabled.includes(item.id) && item.error));
  let sshSetup = $derived(saved?.locations.find(item =>
    item.id === 'ssh' && item.setup && !item.host && !item.error && !saved?.enabled.includes(item.id)));
  let locations = $derived(saved?.locations.filter(item => item !== sshSetup) ?? []);

  function report(problem: unknown) {
    if (problem instanceof ApiError && problem.status === 401) unauthorized(problem);
    else if (problem instanceof ApiError && problem.status === 404) {
      saved = undefined;
      feedback = { role: 'alert', text: 'Workspace settings are unavailable on this server. Update or restart the Pipal server for this address, then retry.' };
    }
    else feedback = { role: 'alert', text: problem instanceof Error ? problem.message : 'Could not load workspace settings.' };
  }
  function toggle(id: WorkspaceLocation, allowed: boolean) {
    enabled = allowed ? [...enabled, id] : enabled.filter(item => item !== id);
    if (!defaultLocation || !enabled.includes(defaultLocation)) defaultLocation = enabled[0] ?? null;
    feedback = undefined;
  }
  async function sync(method: 'GET' | 'PUT' = 'GET') {
    if (busy) return;
    busy = true;
    feedback = undefined;
    const changes = method === 'PUT' && saved
      ? { revision: saved.revision, enabled, defaultLocation, ...(changedYolo && { defaultYolo }) }
      : undefined;
    try {
      saved = await api<WorkspaceSettings>('settings/workspace', method, changes);
      if (changes) {
        await changed();
        feedback = { role: 'status', text: 'Workspace settings saved.' };
      }
    } catch (problem) {
      if (changes && saved && problem instanceof ApiError) {
        enabled = saved.enabled;
        defaultLocation = saved.defaultLocation;
        defaultYolo = saved.defaultYolo ?? false;
        if (problem.status === 409) {
          try { saved = await api<WorkspaceSettings>('settings/workspace'); await changed(); }
          catch (refreshError) { report(refreshError); return; }
        }
      }
      report(problem);
    } finally { busy = false; }
  }
  onMount(() => { void sync(); });
</script>

<svelte:window onstorage={event => {
  if (event.key === workspaceSettingsKey && !dirty) void sync();
}} />
<section aria-labelledby="developer-workspace-title" aria-busy={busy}>
  <h3 id="developer-workspace-title">Developer workspace</h3>
  {#if saved}
    <fieldset disabled={disabled || busy}>
      <legend>Run project tools on</legend>
      {#each locations as item (item.id)}
        <label class="option">
          <input type="checkbox" aria-describedby={'workspace-' + item.id} checked={enabled.includes(item.id)}
            disabled={!!item.setup && !enabled.includes(item.id)} onchange={event => toggle(item.id, event.currentTarget.checked)}>
          {workspaceLocationLabels[item.id]}
        </label>
        <div id={'workspace-' + item.id} class="metadata">
          {#if item.host || item.account}<p>{[item.account, item.host].filter(Boolean).join('@')}</p>{/if}
          {#if item.directory}<p>Projects · <code>{item.directory}</code></p>{/if}
          {#if item.id === 'local'}
            <p>Commands run as {item.account || 'the Pipal service user'} and can read this account’s files, including chats and the saved model login.</p>
          {:else if item.id === 'docker'}
            <p>{dockerShellHint}</p>
          {/if}
          {#if item.setup}<p>{item.setup}</p>{/if}
          {#if item.error}<p class="error">Unavailable · {item.error}</p>{/if}
        </div>
      {/each}
      {#if sshSetup}
        <details><summary>Advanced</summary>
          <h4>Set up SSH</h4>
          <p>{sshSetup.setup}</p>
        </details>
      {/if}
      {#if enabled.length > 1}
        <label class="default">Default for new chats
          <select bind:value={defaultLocation} onchange={() => feedback = undefined}>
            {#each enabled as id (id)}<option value={id}>{workspaceLocationLabels[id]}</option>{/each}
          </select>
        </label>
      {/if}
      <label class="option">
        <input type="checkbox" bind:checked={defaultYolo} aria-describedby="default-yolo-description"
          onchange={() => feedback = undefined}>
        Start new chats in YOLO mode
      </label>
      <p id="default-yolo-description" class="metadata">Automatically approve file edits and shell commands in new chats with workspace access.</p>
      <button type="button" disabled={!dirty && !retry} onclick={() => sync('PUT')}>{busy ? 'Checking…' : !dirty && retry ? 'Retry connection' : 'Save changes'}</button>
    </fieldset>
  {:else if busy}<p role="status">Loading workspace settings…</p>
  {:else}<button type="button" disabled={disabled} onclick={() => sync()}>Retry workspace settings</button>{/if}
  {#if feedback}<p class:error={feedback.role === 'alert'} role={feedback.role}>{feedback.text}</p>{/if}
</section>

<style>
  h3 { margin:0 0 .8rem; font-size:.95rem; font-weight:600; }
  h4 { margin:.65rem 0 0; font-size:.8rem; color:var(--pipal-foreground); }
  fieldset { padding:0; margin:0; border:0; min-width:0; }
  legend, .default { font-size:.78rem; color:var(--muted); }
  .option { display:flex; align-items:center; gap:.55rem; cursor:pointer; font-size:.84rem; font-weight:550; min-height:1.75rem; margin-top:.45rem; }
  input { margin:0; width:1rem; height:1rem; accent-color:var(--pipal-accent); }
  .metadata { margin:0 0 .7rem 1.55rem; }
  p, details { color:var(--muted); font-size:.78rem; margin:.2rem 0 0; overflow-wrap:anywhere; }
  details { margin:.7rem 0; }
  summary { cursor:pointer; color:var(--pipal-accent); }
  .error { color:var(--danger); }
  .default { display:flex; justify-content:space-between; align-items:center; gap:.5rem; margin:.85rem 0 .6rem; }
  button, select { font-size:.8rem; }
  @media (pointer:coarse) { .option { min-height:44px; } }
</style>
