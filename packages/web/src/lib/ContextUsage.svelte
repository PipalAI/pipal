<script lang="ts">
  import type { ConversationSnapshot } from '@pipal/core/contracts';

  let { window: usage, model }: { window: ConversationSnapshot['contextWindow']; model: string } = $props();
  let fraction = $derived(usage.limit ? usage.used / usage.limit : null);
  const count = new Intl.NumberFormat();
  const percent = new Intl.NumberFormat(undefined, {style:'percent', maximumFractionDigits:1});
</script>

<p class="model">{model} · {usage.source}</p>
<div class="pressure">
  {#if fraction !== null}
    <div class="gauge" style:--fill={Math.min(1, fraction) * 100 + '%'}>
      <strong>{fraction > 0 && fraction < 0.001 ? '<0.1%' : percent.format(fraction)}</strong>
    </div>
  {/if}
  <dl>
    <dt>In context</dt><dd>{count.format(usage.used)}</dd>
    <dt>Free</dt><dd>{usage.limit === null ? 'Unknown' : count.format(Math.max(0, usage.limit - usage.used))}</dd>
    <dt>Window</dt><dd>{usage.limit === null ? 'Unknown' : count.format(usage.limit)}</dd>
  </dl>
</div>
{#if usage.limit}
  <progress aria-label="Context window used" max={usage.limit} value={usage.used}></progress>
  <div class="scale" aria-hidden="true"><span>0</span><span>{count.format(usage.limit)} tokens</span></div>
{/if}

<style>
  .model,.scale,dt { color:var(--muted); }
  .model { margin:.2rem 0 .8rem; font-size:.75rem; overflow-wrap:anywhere; }
  .pressure { display:flex; align-items:center; gap:1.1rem; }
  .gauge { flex:none; width:4.75rem; aspect-ratio:1; border-radius:50%; background:conic-gradient(var(--pipal-accent) var(--fill), var(--line) 0); display:grid; place-items:center; }
  strong { width:80%; height:80%; border-radius:50%; background:var(--surface); display:grid; place-items:center; font-size:.95rem; }
  dl { margin:0; flex:1; display:grid; grid-template-columns:auto minmax(0,1fr); gap:.25rem .65rem; font-size:.8rem; }
  dd { margin:0; text-align:right; font-variant-numeric:tabular-nums; }
  progress { display:block; appearance:none; width:100%; height:6px; margin:1rem 0 .25rem; border:0; background:var(--line); }
  progress::-webkit-progress-bar { background:var(--line); }
  progress::-webkit-progress-value { background:var(--pipal-accent); }
  progress::-moz-progress-bar { background:var(--pipal-accent); }
  .scale { display:flex; justify-content:space-between; font-size:.66rem; }
</style>
