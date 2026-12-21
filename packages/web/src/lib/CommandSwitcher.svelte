<script module lang="ts">
  export interface SwitcherItem {
    id: string;
    group: 'Chats' | 'Actions' | 'Extensions';
    label: string;
    detail?: string;
    createdAt?: number;
    run: () => void | Promise<void>;
  }

  const icons = { Chats: 'chats', Actions: 'action', Extensions: 'action' } as const;
</script>

<script lang="ts">
  import { getAbortSignal, onMount, tick } from 'svelte';
  import { chatClock } from './dates';
  import Icon from './Icon.svelte';

  let { items, shortcut, select, close, searchExtensions }: {
    items: (needle: string) => SwitcherItem[]; searchExtensions: (query: string) => Promise<SwitcherItem[]>; shortcut: string; select: (item: SwitcherItem) => void; close: () => void;
  } = $props();
  const id = $props.id();
  let dialog: HTMLDialogElement;
  let list: HTMLDivElement;
  let composing = false;
  let query = $state('');
  let highlighted = $state('');
  let extra = $state.raw<SwitcherItem[]>([]);
  $effect(() => {
    const term = query.trim();
    extra = [];
    if (!term || term.startsWith('/')) return;
    const signal = getAbortSignal();
    const timer = setTimeout(async () => {
      const matches = await searchExtensions(term);
      if (!signal.aborted) extra = matches;
    }, 150);
    return () => clearTimeout(timer);
  });
  let needle = $derived(query.trim().toLowerCase());
  let ranked = $derived(items(needle));
  // Keyboard navigation uses the full group order, including unmounted matches.
  let visible = $derived(extra.length ? ranked.concat(extra) : ranked);
  const batchSize = 48;
  let start = $state(0);
  let end = $state(batchSize);
  let mounted = $derived(visible.slice(Math.min(start, Math.max(0, visible.length - batchSize)), end));
  let active = $derived(mounted.find(item => item.id === highlighted) ?? mounted[0]);
  let groups = $derived(Map.groupBy(mounted, item => item.group));
  let repeated = $derived.by(() => {
    const chats = Map.groupBy(groups.get('Chats') ?? [], item => item.detail + '\0' + item.label);
    return new Set([...chats.values()].filter(rows => rows.length > 1).flat());
  });
  async function loadOnApproach() {
    if (start && list.scrollTop < 200) {
      const bottom = list.scrollHeight - list.scrollTop;
      start = Math.max(0, start - batchSize);
      await tick();
      list.scrollTop = list.scrollHeight - bottom;
    } else if (end < visible.length && list.scrollHeight - list.scrollTop - list.clientHeight < 200) end += batchSize;
  }
  const optionId = (item: SwitcherItem) => id + '-option-' + encodeURIComponent(item.id);

  onMount(() => { dialog.showModal(); });
  export function dismiss() {
    dialog.close();
    close();
  }

  function choose(item: SwitcherItem) {
    dismiss();
    select(item);
  }
  function keys(event: KeyboardEvent) {
    if (composing || event.isComposing || event.keyCode === 229 || !active) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) choose(active);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const index = (visible.indexOf(active) + (event.key === 'ArrowUp' ? -1 : 1) + visible.length) % visible.length;
      // Jump directly to the opposite end on wrap, even with thousands of results.
      if (index < start || index >= end) {
        start = Math.max(0, index - batchSize + 1);
        end = index + batchSize;
      }
      const next = visible[index];
      highlighted = next.id;
      void tick().then(() => document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' }));
    }
  }
</script>

<dialog bind:this={dialog} class="switcher" aria-label="Quick switcher" closedby="any"
  onclose={event => { if (event.currentTarget.isConnected) close(); }}
  oncancel={event => { event.preventDefault(); if (!composing) dismiss(); }}>
  <div class="search">
    <Icon name="search"/>
    <input type="text" role="combobox" aria-label="Search chats, actions and commands"
      aria-expanded="true" aria-autocomplete="list" aria-controls={id + '-list'}
      aria-activedescendant={active ? optionId(active) : undefined} placeholder="Find a chat or action…"
      autocomplete="off" autocapitalize="off" spellcheck="false" value={query}
      oninput={event => { query = event.currentTarget.value; highlighted = ''; start = 0; end = batchSize; list.scrollTop = 0; }}
      oncompositionstart={() => composing = true} oncompositionend={() => composing = false} onkeydown={keys}/>
    <button type="button" class="dialog-close" aria-label="Close quick switcher" title="Close (Esc)" onclick={dismiss}><Icon name="close" /></button>
  </div>
  <div bind:this={list} class="list" onscroll={loadOnApproach} id={id + '-list'} role="listbox" aria-label="Results">
    {#each groups as [group, rows] (group)}
      <div role="group" aria-labelledby={id + group}>
        <div class="group-label" id={id + group}>{group}</div>
        {#each rows as item (item.id)}
          <button type="button" role="option" id={optionId(item)} class="result" tabindex="-1"
            aria-selected={active?.id === item.id} onpointermove={event => { if (event.pointerType === 'mouse') highlighted = item.id; }}
            onclick={() => choose(item)}>
            <Icon name={icons[item.group]}/>
            <span class="label">{item.label}</span>
            {#if item.createdAt !== undefined && repeated.has(item)}
              <span class="detail timed">{item.detail} <bdi>{chatClock.format(item.createdAt)}</bdi></span>
            {:else if item.detail}<span class="detail">{item.detail}</span>{/if}
          </button>
        {/each}
      </div>
    {/each}
  </div>
  {#if !visible.length}<p class="empty" role="status">No matches</p>{/if}
  <div class="hints" aria-hidden="true">
    <span><kbd>↑↓</kbd> navigate</span><span><kbd>↵</kbd> open</span><span><kbd>{shortcut}</kbd> toggle</span>
  </div>
</dialog>

<style>
  .switcher { width:min(42rem,calc(100% - 2rem)); max-height:min(39rem,80dvh); padding:0; overflow:hidden;
    color:var(--pipal-foreground); background:var(--surface); border:2px solid var(--control-border); border-radius:var(--radius); }
  .switcher[open] { display:flex; flex-direction:column; }
  .switcher::backdrop { background:var(--overlay); }
  .search { display:flex; align-items:center; gap:.7rem; flex:none; padding:.6rem .6rem .6rem 1rem; border-bottom:1px solid var(--line); }
  .search:has(input:focus-visible) { border-color:var(--pipal-accent); }
  .search > :global(svg) { flex:none; width:1.15rem; height:1.15rem; }
  input { flex:1; min-width:0; border:0; padding:.2rem 0; background:transparent; outline:0; font-size:.94rem; }
  input::placeholder { color:var(--muted); }
  kbd { font:600 .68rem/1.35 var(--pipal-font-mono); padding:.1rem .3rem; border:1px solid var(--control-border); border-radius:var(--radius-sm); color:var(--muted); background:var(--surface); }
  .list { min-height:0; padding:.25rem .45rem .45rem; overflow:auto; overscroll-behavior:contain; }
  .group-label { padding:.75rem .55rem .3rem; color:var(--muted); font-size:.66rem; font-weight:650; letter-spacing:.08em; text-transform:uppercase; }
  .result { display:flex; align-items:center; gap:.65rem; width:100%; min-height:2.15rem; padding:.34rem .55rem; text-align:left;
    font-size:.83rem; border:0; background:transparent; }
  .result[aria-selected="true"] { box-shadow:inset 2px 0 var(--pipal-accent); background:var(--tint); }
  .result :global(svg) { flex:none; color:var(--muted); }
  .label,.detail { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .detail { flex:none; max-width:47%; margin-left:auto; color:var(--muted); font-size:.72rem; }
  .timed { text-align:end; white-space:normal; }
  .timed bdi { display:inline-block; font-variant-numeric:tabular-nums; }
  .empty { padding:1.3rem 1rem 2rem; color:var(--muted); font-size:.84rem; }
  .hints { display:flex; align-items:center; flex:none; gap:1.2rem; padding:.6rem 1rem; border-top:1px solid var(--line); color:var(--muted); font-size:.71rem; }
  .hints span { display:flex; align-items:center; gap:.4rem; }
  @media (pointer:coarse), (max-width:760px) {
    .dialog-close { width:44px; height:44px; }
    .result { min-height:44px; }
    .hints { display:none; }
  }
  @media (max-width:760px) {
    .switcher { width:calc(100% - 1rem); max-height:78dvh; margin:max(1rem,env(safe-area-inset-top)) auto auto; }
    .search { gap:.55rem; padding:.35rem .35rem .35rem .85rem; }
    input { font-size:1rem; }
    .result { gap:.45rem; }
    .detail:not(.timed) { max-width:38%; }
    .timed bdi { display:block; }
  }
</style>
