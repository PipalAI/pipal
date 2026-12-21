<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { GoUsage } from '@pipal/core/contracts';
  import { api, getUnauthorizedHandler } from './api';

  const labels = [['rolling', '5 hours'], ['weekly', 'Weekly'], ['monthly', 'Monthly']] as const;
  const handleUnauthorized = getUnauthorizedHandler();
  const controller = new AbortController();
  let usage = $state.raw<GoUsage>();
  let error = $state('');
  let checking = $state(false);

  onDestroy(() => controller.abort());
  async function check() {
    checking = true;
    error = '';
    try { usage = await api<GoUsage>('providers/opencode-go/usage', 'GET', undefined, controller.signal); }
    catch (e) {
      usage = undefined;
      if (!controller.signal.aborted && !handleUnauthorized(e)) error = e instanceof Error ? e.message : 'Could not check usage.';
    } finally { checking = false; }
  }
</script>

<div>
  <strong>OpenCode Go plan</strong>
  <button type="button" disabled={checking} onclick={check}>{checking ? 'Checking…' : usage ? 'Refresh usage' : 'Check usage'}</button>
</div>
{#if error}<p class="error" role="alert">{error}</p>{/if}
{#if usage}
  <table aria-label="OpenCode Go usage" aria-live="polite">
    <thead><tr><th>Window</th><th>Used</th><th>Resets</th></tr></thead>
    <tbody>
      {#each labels as [key, title]}
        {const meter = $derived(usage[key])}
        {const date = $derived(new Date(meter.resetsAt))}
        <tr><th scope="row">{title}</th>
          <td class={{ limited:meter.limited }}>{meter.percent}%{#if meter.limited}<span class="visually-hidden"> used, limit reached</span>{/if}</td>
          <td><time datetime={date.toISOString()}>{date.toLocaleString(undefined, { month:'short', day:'numeric', hour:'numeric', minute:'2-digit' })}</time></td>
        </tr>
      {/each}
    </tbody>
  </table>
{/if}

<style>
  div { display:flex; align-items:center; justify-content:space-between; gap:.5rem; margin-bottom:.4rem; }
  button { min-height:var(--composer-control); }
  table { width:100%; margin-bottom:.5rem; font:inherit; font-variant-numeric:tabular-nums; }
  th,td { padding:.2rem 0; text-align:right; }
  th:first-child { text-align:left; }
  td { color:var(--pipal-foreground); }
  .limited { color:var(--danger); font-weight:600; }
</style>
