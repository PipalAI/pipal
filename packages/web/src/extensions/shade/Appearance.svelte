<script lang="ts">
  import { onMount } from 'svelte';
  import type { UiContext } from '../../lib/ui-extensions';
  import { accents, fonts, mountPreferences, preferences, setPreferences, shadePalette, sizes, toolbarColors, type Preferences } from './appearance/preferences';
  import './appearance/workspace.css';

  let {}: { context: UiContext } = $props();
  let expanded = $state(false);
  onMount(mountPreferences);

  function capitalize(value: string) {
    return value[0].toUpperCase() + value.slice(1);
  }
</script>

{#snippet field(label: string, key: keyof Preferences, options: [string, string][], locked?: boolean)}
  <label>
    <span>{label}</span>
    <span class={['select-wrap', { accent: key === 'accent' && !locked }]}>
      <select disabled={locked} title={locked ? 'Select a Shade palette to change its accent' : undefined}
        value={$preferences[key]} onchange={e => setPreferences({ [key]: e.currentTarget.value })}>
        {#each options as [value, name]}
          <option {value} style:--color={key === 'accent' && value !== 'theme' ? 'var(--palette-' + value + ')' : undefined}>{name}</option>
        {/each}
      </select>
    </span>
  </label>
{/snippet}

<details class="shade-preferences" bind:open={expanded}>
  <summary>Shade preferences</summary>
  {#if expanded}
    <div class="fields">
      {@render field('UI font', 'uiFont', Object.entries(fonts))}
      {@render field('Chat font', 'chatFont', Object.entries(fonts))}
      {@render field('Accent', 'accent', accents.map(color => [color, color === 'theme' ? 'Default' : capitalize(color)]), !$shadePalette)}
      {@render field('Text size', 'size', Object.entries(sizes))}
      {@render field('Browser toolbar', 'toolbar', toolbarColors.map(color => [color, capitalize(color)]))}
      <label class="home">
        <input type="checkbox" checked={$preferences.home === 'on'} onchange={e => setPreferences({ home: e.currentTarget.checked ? 'on' : 'off' })} />
        Show Shade home panel
      </label>
    </div>
  {/if}
</details>

<style>
  .shade-preferences {
    margin:.75rem 0 0;
    padding:0;
    border:1px solid var(--line);
    border-radius:var(--radius);
    background:var(--surface);
    color:var(--pipal-foreground);
  }
  summary {
    display:flex;
    align-items:center;
    justify-content:space-between;
    min-height:var(--shade-control,30px);
    padding:.6rem .75rem;
    font-size:var(--shade-ui,.8125rem);
    font-weight:600;
    cursor:pointer;
    list-style:none;
  }
  summary::-webkit-details-marker { display:none; }
  summary::after, .select-wrap::after {
    content:"";
    width:.42rem;
    height:.42rem;
    border:solid currentColor;
    border-width:0 1.5px 1.5px 0;
    transform:rotate(45deg);
    color:var(--muted);
    pointer-events:none;
  }
  summary::after { margin-inline-end:.2rem; transform:rotate(-45deg); }
  details[open] summary::after { transform:rotate(45deg); }
  details[open] summary { border-bottom:1px solid var(--line); }
  .fields { display:grid; gap:.4rem; padding:.65rem .75rem 0; }
  label {
    display:grid;
    grid-template-columns:minmax(0,1fr) minmax(0,1.75fr);
    align-items:center;
    gap:.6rem;
    color:var(--muted);
    font-size:var(--shade-meta,.75rem);
  }
  .select-wrap { position:relative; min-width:0; display:grid; }
  .accent select { padding-inline-start:1.75rem; }
  .accent::before, .accent option:not(:first-child)::before {
    content:""; width:.65em; height:.65em; border-radius:50%; background:var(--color,var(--pipal-accent));
  }
  .accent::before { position:absolute; left:.65rem; top:50%; translate:0 -50%; pointer-events:none; z-index:1; }
  .select-wrap::after { position:absolute; inset-inline-end:.75rem; top:50%; translate:0 -70%; }
  select {
    appearance:none;
    width:100%;
    min-width:0;
    min-height:var(--shade-control,30px);
    padding:.35rem 1.85rem .35rem .65rem;
    border:1px solid var(--control-border);
    border-radius:var(--radius-sm);
    background:var(--pipal-background);
    color:var(--pipal-foreground);
    font:inherit;
    font-size:var(--shade-ui,.8125rem);
    cursor:pointer;
  }
  select:hover:not(:disabled) { background:var(--shade-hover,var(--tint)); }
  select:focus-visible, summary:focus-visible {
    outline:2px solid var(--shade-accent-ink,var(--pipal-accent));
    outline-offset:-2px;
  }
  .select-wrap:has(:disabled) { opacity:.6; }
  select:disabled { cursor:default; }
  .home {
    display:flex;
    gap:.55rem;
    margin-top:.25rem;
    padding:.65rem 0;
    border-top:1px solid var(--line);
    color:var(--pipal-foreground);
    cursor:pointer;
  }
  .home input { width:1rem; height:1rem; margin:0; accent-color:var(--pipal-accent); }

  /* Use the browser's accessible picker, with palette colors where supported. */
  @supports (appearance:base-select) {
    @media (pointer:fine) {
      select, select::picker(select) { appearance:base-select; }
      select::picker-icon { display:none; }
      select::picker(select) {
        margin-block:.2rem;
        padding:.22rem;
        border:1px solid var(--control-border);
        border-radius:var(--radius);
        background:var(--surface);
        color:var(--pipal-foreground);
        font:var(--shade-ui,.8125rem)/1.4 var(--pipal-font);
      }
      option {
        display:flex;
        align-items:center;
        gap:.5rem;
        padding:.45rem .5rem;
        border-radius:var(--radius-sm);
        cursor:pointer;
      }
      option:checked { color:var(--shade-accent-ink,var(--pipal-accent)); }
      option::checkmark { order:1; margin-inline-start:auto; }
      option:hover, option:focus-visible { background:var(--shade-hover,var(--tint)); color:var(--pipal-foreground); }
    }
  }
  @media (pointer:coarse) { summary, select, .home { min-height:44px; } }
  @media (max-width:420px) {
    label { grid-template-columns:minmax(0,.52fr) minmax(0,1.48fr); }
    .fields { padding-inline:.55rem; }
  }
  @media (max-width:370px) {
    label { grid-template-columns:1fr; gap:.2rem; }
  }
  @media (forced-colors:active) {
    select { appearance:auto; }
    .select-wrap::before, .select-wrap::after { display:none; }
    .select-wrap:has(:disabled) { opacity:1; }
  }
</style>
