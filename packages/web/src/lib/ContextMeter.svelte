<script lang="ts">
  import { modelFailureReasons, type ConversationSnapshot } from '@pipal/core/contracts';
  import ContextUsage from './ContextUsage.svelte';
  import Icon from './Icon.svelte';

  let { window: usage, model, lastFailure, openStats }: {
    window: ConversationSnapshot['contextWindow']; model: string; lastFailure?: ConversationSnapshot['lastCompactionFailure']; openStats: () => void;
  } = $props();
  const id = $props.id();
  let panel: HTMLDivElement;
  let trigger: HTMLButtonElement;
  const count = new Intl.NumberFormat();
  const short = new Intl.NumberFormat(undefined, {notation:'compact', maximumFractionDigits:1});
  const percent = new Intl.NumberFormat(undefined, {style:'percent', maximumFractionDigits:0});
  let fraction = $derived(usage.limit ? usage.used / usage.limit : null);
  let label = $derived(fraction === null ? short.format(usage.used) + ' tokens'
    : fraction > 0 && fraction < 0.01 ? '<1%' : percent.format(fraction));
  let hint = $derived(count.format(usage.used) + (usage.limit ? ' of ' + count.format(usage.limit) : '') + ' tokens in context · ' + usage.source);
  function details() {
    panel.hidePopover();
    trigger.focus({ preventScroll:true });
    openStats();
  }
</script>

<div class="meter">
  <button bind:this={trigger} class="trigger" type="button" popovertarget={id} aria-haspopup="dialog"
    aria-label={'Context window, ' + label} aria-describedby={id + '-hint'}>
    <i aria-hidden="true" style:--fill={Math.min(1, fraction ?? 0) * 100 + '%'}></i>{label}
  </button>
  <span class="hint" role="tooltip" id={id + '-hint'}>{hint}</span>
  <div bind:this={panel} class="context-panel" id={id} popover="auto" role="dialog" aria-labelledby={id + '-title'}>
    <div class="title-row">
      <h2 id={id + '-title'}>Context window</h2>
      <button class="close" type="button" aria-label="Close context window" popovertarget={id} popovertargetaction="hide"><Icon name="close"/></button>
    </div>
    <ContextUsage window={usage} {model} />
    {#if lastFailure}
      <p class="last-failure"><strong>Last compaction failure</strong><br />{modelFailureReasons[lastFailure.reason]}</p>
    {/if}
    <button class="stats" type="button" aria-haspopup="dialog" onclick={details}>Session stats</button>
  </div>
</div>

<style>
  .meter { position:relative; }
  .trigger { display:flex; align-items:center; gap:.4rem; height:var(--composer-control); padding:0 .5rem; background:transparent; border-color:transparent; color:var(--muted); white-space:nowrap; font:600 .75rem var(--pipal-font); anchor-name:--pipal-context; }
  .trigger:focus-visible,.meter:has(:popover-open) .trigger { border-color:var(--control-border); color:var(--pipal-accent); }
  .trigger i { width:1rem; height:1rem; border-radius:50%; background:conic-gradient(var(--pipal-accent) var(--fill), var(--control-border) 0); mask:radial-gradient(closest-side,transparent 57%,black 62%); }
  .hint { position:absolute; z-index:1; bottom:calc(100% + .4rem); right:0; padding:.4rem .65rem; width:max-content; max-width:min(17rem,60vw); color:var(--pipal-foreground); border:1px solid var(--control-border); background:var(--surface); font-size:.72rem; pointer-events:none; opacity:0; }
  .meter:not(:has(:popover-open)) .trigger:focus-visible + .hint { opacity:1; }
  @media (hover:hover) { .meter:not(:has(:popover-open)) .trigger:hover + .hint { opacity:1; } }
  .context-panel { width:min(19.5rem,calc(100vw - 2rem)); max-height:calc(100dvh - 1rem); padding:1rem; border:2px solid var(--control-border); border-radius:var(--radius); color:var(--pipal-foreground); background:var(--surface); }
  @supports (bottom:anchor(top)) {
    .context-panel { position-anchor:--pipal-context; inset:.5rem anchor(right) calc(anchor(--pipal-composer top) + 8px) auto; margin:0; align-self:safe end; }
  }
  .title-row { display:flex; align-items:center; justify-content:space-between; }
  h2 { font-size:.85rem; }
  .close { display:grid; place-items:center; padding:.3rem; }
  .stats { margin-top:.85rem; padding:.45rem .7rem; font-size:.78rem; font-weight:600; }
  .last-failure { margin-top:.85rem; font-size:.8rem; }
  @container (max-width:22rem) {
    .trigger { min-width:44px; padding-inline:0; justify-content:center; }
  }
  @media (max-width:760px) {
    .context-panel { inset:.5rem .5rem max(.5rem, env(safe-area-inset-bottom)); width:auto; margin:auto 0 0; max-height:stretch; }
    .stats,.close { min-height:40px; }
  }
</style>
