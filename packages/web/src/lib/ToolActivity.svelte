<script lang="ts">
  import Icon from './Icon.svelte';

  let { name, status, output }: { name: string; status: string; output: string } = $props();
  let autoOpen = $derived((name === 'bash' || name === 'powershell') && (status === 'running' || status === 'failed'));
  let open = $derived(autoOpen);
</script>

<details class="tool-activity" bind:open>
  <summary>
    <span class="caret"><Icon name="chevron"/></span>
    <span>{name} <span class="status" class:failed={status === 'failed'}>· {status}</span></span>
  </summary>
  <pre>{output}</pre>
</details>

<style>
  .tool-activity { line-height:1.5; overflow-wrap:anywhere; }
  summary { display:flex; align-items:center; gap:.5rem; min-height:2.25rem; list-style:none; }
  summary::-webkit-details-marker { display:none; }
  summary:hover { background:var(--tint); }
  summary:focus-visible { outline-offset:-2px; }
  .caret { display:inline-flex; flex:none; color:var(--muted); }
  .caret :global(svg) { width:12px; height:12px; }
  details[open] .caret { transform:rotate(90deg); }
  .status { color:var(--muted); }
  .failed { color:var(--danger); }
</style>
