<script lang="ts">
  import { tick } from 'svelte';
  import type { ConversationPatch, ConversationSummary } from '@pipal/core/contracts';
  import Icon from './Icon.svelte';

  let { row, busy, created, running, save, routines }: {
    row: ConversationSummary;
    busy: boolean;
    created?: string;
    running: boolean;
    save: (patch: ConversationPatch) => Promise<boolean>;
    routines: () => void;
  } = $props();

  const id = $props.id();
  let panel: HTMLDivElement;
  let trigger: HTMLButtonElement;
  let titleInput = $state<HTMLInputElement>(null!);
  let title = $state<string>();
  let editing = $derived(title !== undefined);
  let trimmedTitle = $derived(title?.trim());
  let open = $state(false);

  $effect(() => {
    if (!open || (CSS.supports('position-anchor: auto') && CSS.supports('top: anchor(bottom)'))) return;
    const nav = trigger.closest('nav')!;
    function place() {
      const button = trigger.getBoundingClientRect();
      const list = nav.getBoundingClientRect();
      if (!button.width || button.bottom <= list.top || button.top >= list.bottom) {
        panel.hidePopover();
        return;
      }
      const menu = panel.getBoundingClientRect();
      const below = button.bottom + 4;
      const top = below + menu.height <= window.innerHeight - 8 ? below : button.top - menu.height - 4;
      panel.style.top = Math.max(8, top) + 'px';
      panel.style.left = Math.max(8, Math.min(button.left, window.innerWidth - menu.width - 8)) + 'px';
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(nav);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  });

  async function rename() {
    title = row.title;
    await tick();
    titleInput.focus();
    titleInput.select();
  }

  function leaveOptions({ relatedTarget: next }: FocusEvent) {
    // Leave Tab's destination alone and keep unfinished title edits available.
    if (open && !editing && next instanceof Node && next !== trigger && !panel.contains(next)) panel.hidePopover();
  }

  function dismiss() {
    panel.hidePopover();
    trigger.focus({ preventScroll:true });
  }

  async function apply(patch: ConversationPatch) {
    const nav = trigger.closest('nav');
    if (!await save(patch)) return;
    await tick();
    if (panel?.matches(':popover-open')) dismiss();
    else if (patch.pinned !== undefined && trigger?.isConnected && document.activeElement === document.body) trigger.focus();
    else if (!trigger?.isConnected && document.activeElement === document.body) {
      const next = nav?.querySelector<HTMLElement>('a[aria-current="page"]') ?? nav?.querySelector<HTMLElement>('a[href]')
        ?? nav?.parentElement?.querySelector<HTMLInputElement>('input[type="search"]');
      next?.focus({ preventScroll:patch.pinned === undefined });
    }
    if (patch.pinned !== undefined && trigger === document.activeElement) trigger.scrollIntoView({ block: 'nearest' });
  }
</script>

<button bind:this={trigger} class="row-options" type="button" popovertarget={id} disabled={busy}
  onfocusout={leaveOptions} title="Chat options" aria-label={'Options for ' + row.title}>
  <Icon name="more" />
</button>
<div bind:this={panel} {id} popover="auto" class={['actions', { editing }]} role="group" aria-label="Chat options"
  onfocusout={leaveOptions} ontoggle={event => {
    open = event.newState === 'open';
    if (open) title = undefined;
  }}>
  {#if open && editing}
    <form onsubmit={event => { event.preventDefault(); if (!busy && trimmedTitle) void apply({title:trimmedTitle}); }}>
      <label>Conversation title
        <input bind:this={titleInput} bind:value={title} required maxlength="160" readonly={busy} />
      </label>
      <div class="form-actions">
        <button type="button" onclick={dismiss} disabled={busy}>Cancel</button>
        <button class="primary" disabled={busy || !trimmedTitle}>Save</button>
      </div>
    </form>
  {:else if open}
    {#if created}<small>{created}</small>{/if}
    <button class="action" type="button" onclick={rename} disabled={busy}><Icon name="pencil" />Rename</button>
    <button class="action" type="button" disabled={busy} onclick={() => apply({ pinned: row.pinnedAt === undefined })}>
      <Icon name="pin" />{row.pinnedAt === undefined ? 'Pin' : 'Unpin'}
    </button>
    <button class="action" type="button" aria-haspopup="dialog" onclick={() => { dismiss(); routines(); }} disabled={busy}><Icon name="calendar" />Routines</button>
    <button class="action" type="button" onclick={() => apply({archived:!row.archived})} disabled={busy || running}>
      <Icon name="archive" />{row.archived ? 'Restore' : 'Archive'}
    </button>
  {/if}
</div>

<style>
  .row-options {
    flex:none; display:grid; place-items:center; width:28px; height:28px; margin-inline-end:2px;
    padding:0; border:0; border-radius:var(--radius-sm); color:var(--muted); background:transparent;
  }
  .row-options:focus-visible { outline-offset:-2px; }
  .row-options:hover,.row-options:has(+ :popover-open) { color:var(--pipal-foreground); background:var(--tint); }
  @media (hover:hover) and (pointer:fine) {
    .row-options {
      position:absolute; inset-inline-end:2px; margin:0; background:var(--chat-row-background);
      transition:opacity 150ms ease;
    }
    .row-options::before {
      content:""; position:absolute; inset-block:0; inset-inline-end:100%; width:12px; pointer-events:none;
      background:linear-gradient(to right, transparent, var(--chat-row-background));
    }
    .row-options:dir(rtl)::before { background:linear-gradient(to left, transparent, var(--chat-row-background)); }
    :global(.chat-row:not(:hover):not(:focus-within)) .row-options:not(:has(+ :popover-open)) { opacity:0; pointer-events:none; }
  }
  @media (prefers-reduced-motion:reduce) { .row-options { transition:none; } }
  .actions {
    position:fixed; inset:auto; margin:0;
    --panel-width:9.5rem; width:min(var(--panel-width), calc(100vw - 1rem)); padding:4px;
    color:var(--pipal-foreground); background:var(--pipal-background); border:1px solid var(--control-border);
    border-radius:var(--radius); font:500 .82rem/1.4 var(--pipal-font); box-shadow:0 4px 14px #0002;
  }
  .actions:has(small) { --panel-width:13rem; }
  small { display:block; padding:.4rem .5rem; color:var(--muted); font-size:.72rem; border-bottom:1px solid var(--line); }
  .editing { --panel-width:17rem; padding:12px; }
  @supports (position-anchor:auto) and (top:anchor(bottom)) {
    .actions {
      position-anchor:auto; top:calc(anchor(bottom) + 4px);
      left:clamp(.5rem, anchor(left), calc(100vw - var(--panel-width) - .5rem));
      position-try-fallbacks:flip-block; position-visibility:anchors-visible;
    }
  }
  .action { display:flex; align-items:center; gap:.6rem; width:100%; padding:.5rem .6rem; border:0; background:transparent; }
  .action :global(svg) { color:var(--muted); }
  label { display:grid; gap:5px; font-size:.75rem; }
  input { width:100%; padding:.45rem; font-size:.85rem; }
  .form-actions { display:flex; justify-content:flex-end; gap:.35rem; margin-top:.6rem; }
  .form-actions button { padding:.35rem .65rem; }
  @media (pointer:coarse) {
    .row-options { width:44px; height:44px; }
    .actions button { min-height:44px; }
    input { font-size:1rem; }
  }
</style>
