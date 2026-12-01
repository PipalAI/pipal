<script lang="ts">
  import type { ToolCall, Transcript } from './transcript.svelte';
  import Icon from './Icon.svelte';
  import ToolActivity from './ToolActivity.svelte';

  let { calls, transcript }: { calls: ToolCall[]; transcript: Transcript } = $props();
  let names = $derived([...new Set(calls.map(call => call.name))]);
  let rows = $derived(calls.map(call => {
    const activity = transcript.activity(call);
    return { call, status: activity?.status ?? 'call', output: activity?.output ?? '' };
  }));
  let statuses = $derived(Map.groupBy(rows.filter(row => row.status !== 'completed' && row.status !== 'done'), row => row.status));
  let visited = $state(false);
</script>

{#snippet activities()}
  {#each rows as {call, status, output} (call)}
    <ToolActivity name={call.name} args={call.arguments} {status} {output}/>
  {/each}
{/snippet}

{#if calls.length === 1}
  {@render activities()}
{:else}
  <details class="tool-group" ontoggle={event => { if (event.currentTarget.open) visited = true; }}>
    <summary>
      <span class="caret"><Icon name="chevron"/></span>
      <strong>{calls.length} tool calls</strong>
      <span class="names">· {names.slice(0, 3).join(', ')}{names.length > 3 ? '…' : ''}</span>
      <span class="statuses">
        {#each statuses as [status, entries] (status)}
          <span class:failed={status === 'failed'}>{entries.length} {status === 'call' ? 'awaiting result' : status}</span>
        {:else}
          <span class="success" role="img" aria-label="Completed" title="Completed"><Icon name="check"/></span>
        {/each}
      </span>
    </summary>
    {#if visited}{@render activities()}{/if}
  </details>
{/if}

<style>
  .tool-group > summary { display:flex; align-items:center; gap:.45rem; min-height:2.25rem; list-style:none; }
  summary::-webkit-details-marker { display:none; }
  summary:hover { background:var(--tint); }
  summary:focus-visible { outline-offset:-2px; }
  .caret { display:inline-flex; }
  .caret :global(svg) { width:12px; height:12px; }
  .tool-group[open] > summary > .caret { transform:rotate(90deg); }
  strong { flex:none; font-weight:550; color:var(--pipal-foreground); }
  .names { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .statuses { display:flex; flex-wrap:wrap; justify-content:end; gap:.4rem; margin-inline-start:auto; font-size:.72rem; }
  .failed { color:var(--danger); }
  .success { display:inline-flex; color:var(--pipal-accent); }
  .tool-group > :global(.tool-activity) { margin:0; border:0; border-top:1px solid var(--line); border-radius:0; background:transparent; }
</style>
