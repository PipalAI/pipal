<script lang="ts">
  import type { UiContext } from '../../lib/ui-extensions';
  import Icon from '../../lib/Icon.svelte';
  import { starters, insertStarter } from './prompts';

  let { context }: { context: UiContext } = $props();
  const id = $props.id();
  let menu = $state<HTMLDivElement>();
  let open = $state(false);
</script>

{#if !context.conversationId}
  <button type="button" class="trigger" aria-label="Conversation starters" title="Conversation starters"
    popovertarget={id} disabled={!context.canEditDraft}>
    <Icon name="bulb"/><span>Starters</span>
  </button>
  <div bind:this={menu} {id} popover="auto" class="starter-menu" role="group" aria-label="Conversation starters"
    onbeforetoggle={event => { open = event.newState === 'open'; }}>
    {#each open ? starters : [] as [label, prompt]}
      <button type="button" disabled={!context.canEditDraft} onclick={() => {
        menu?.hidePopover();
        insertStarter(context, prompt);
      }}>{label}<span aria-hidden="true">↗</span></button>
    {/each}
  </div>
{/if}

<style>
  .trigger { anchor-name:--pipal-starters; display:inline-flex; align-items:center; justify-content:center; gap:.35rem;
    height:var(--composer-control); padding:0 .5rem; color:var(--muted); background:transparent; border:0; font-size:.8rem; }
  .trigger:has(+ :popover-open) { color:var(--pipal-foreground); background:var(--tint); }
  .starter-menu { padding:.25rem; min-width:11rem; max-height:min(32rem,70dvh); overflow:auto; border:1px solid var(--control-border); border-radius:var(--radius);
    color:var(--pipal-foreground); background:var(--pipal-background); }
  @supports (bottom:anchor(top)) {
    .starter-menu { position-anchor:--pipal-starters; inset:auto; bottom:calc(anchor(top) + .4rem);
      right:anchor(right); position-try-fallbacks:flip-inline,flip-block; margin:0; }
  }
  .starter-menu button { width:100%; display:flex; align-items:center; justify-content:space-between; gap:1rem;
    padding:.55rem .65rem; border:0; background:transparent; font-size:.85rem; text-align:start; }
  .starter-menu button span { color:var(--muted); }
  @container (max-width:27rem) {
    .trigger { width:var(--composer-control); padding:0; }
    .trigger span { display:none; }
  }
  @media (pointer:coarse) { .starter-menu button { min-height:44px; } }
</style>
