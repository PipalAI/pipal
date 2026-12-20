<script module lang="ts">
  export interface SwitcherItem {
    id: string;
    group: 'Chats' | 'Actions' | 'Extensions';
    label: string;
    detail?: string;
    run: () => void | Promise<void>;
  }

  const icons = { Chats: 'chats', Actions: 'action', Extensions: 'action' } as const;

  // Exact names and prefixes lead. Initials and other subsequences still find longer titles.
  function match(query: string, value: string) {
    const text = value.toLowerCase();
    if (text === query) return 4;
    if (text.startsWith(query)) return 3;
    if (text.includes(query)) return 2;
    let end = -1;
    for (const letter of query) {
      end = text.indexOf(letter, end + 1);
      if (end < 0) return 0;
    }
    return 1 + query.length / (end + 2);
  }
</script>

<script lang="ts">
  import { getAbortSignal, onMount, tick } from 'svelte';
  import Icon from './Icon.svelte';

  let { items, shortcut, select, close, searchExtensions }: {
    items: SwitcherItem[]; searchExtensions: (query: string) => Promise<SwitcherItem[]>; shortcut: string; select: (item: SwitcherItem) => void; close: () => void;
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
  let ranked = $derived.by(() => {
    if (!needle) return items;
    const candidates = needle.startsWith('/') ? items.filter(item => item.group === 'Actions' && item.detail?.startsWith('/')) : items;
    return candidates.map(item => ({
      item,
      score: Math.max(match(needle, item.label), item.detail ? match(needle, item.detail) / 2 : 0)
    })).filter(result => result.score > 0).sort((a, b) => b.score - a.score).map(result => result.item);
  });
  // Keyboard navigation uses the full group order, including unmounted matches.
  let visible = $derived(Array.from(Map.groupBy(ranked.concat(extra), item => item.group), ([group, rows]) =>
    !needle && group === 'Chats' ? rows.slice(0, 6) : rows).flat());
  const batchSize = 48;
  let start = $state(0);
  let end = $state(batchSize);
  let mounted = $derived(visible.slice(Math.min(start, Math.max(0, visible.length - batchSize)), end));
  let active = $derived(mounted.find(item => item.id === highlighted) ?? mounted[0]);
  let groups = $derived(Map.groupBy(mounted, item => item.group));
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
      aria-activedescendant={active ? optionId(active) : undefined} placeholder="Search chats and commands…"
      autocomplete="off" autocapitalize="off" spellcheck="false" value={query}
      oninput={event => { query = event.currentTarget.value; highlighted = ''; start = 0; end = batchSize; list.scrollTop = 0; }}
      oncompositionstart={() => composing = true} oncompositionend={() => composing = false} onkeydown={keys}/>
    <button type="button" class="escape" aria-label="Close quick switcher" onclick={dismiss}>esc</button>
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
            {#if item.detail}<span class="detail">{item.detail}</span>{/if}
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
  .search { display:flex; align-items:center; gap:.7rem; flex:none; padding:.85rem 1rem; border-bottom:1px solid var(--line); }
  .search > :global(svg) { flex:none; width:1.15rem; height:1.15rem; }
  input { flex:1; min-width:0; border:0; padding:.2rem 0; background:transparent; outline:0; font-size:.94rem; }
  input::placeholder { color:var(--muted); }
  .escape,kbd { font:600 .68rem/1.35 var(--pipal-font-mono); padding:.1rem .3rem; border:1px solid var(--control-border); border-radius:var(--radius-sm); color:var(--muted); background:var(--surface); }
  .list { min-height:0; padding:.25rem .45rem .45rem; overflow:auto; overscroll-behavior:contain; }
  .group-label { padding:.75rem .55rem .3rem; color:var(--muted); font-size:.66rem; font-weight:650; letter-spacing:.08em; text-transform:uppercase; }
  .result { display:flex; align-items:center; gap:.65rem; width:100%; min-height:2.15rem; padding:.34rem .55rem; text-align:left;
    font-size:.83rem; border:1px solid transparent; background:transparent; }
  .result[aria-selected="true"] { border-color:var(--control-border); background:var(--tint); }
  .result :global(svg) { flex:none; color:var(--muted); }
  .label,.detail { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .detail { flex:none; max-width:47%; margin-left:auto; color:var(--muted); font-size:.72rem; }
  .empty { padding:1.3rem 1rem 2rem; color:var(--muted); font-size:.84rem; }
  .hints { display:flex; align-items:center; flex:none; gap:1.2rem; padding:.6rem 1rem; border-top:1px solid var(--line); color:var(--muted); font-size:.71rem; }
  .hints span { display:flex; align-items:center; gap:.4rem; }
  @media (max-width:760px) {
    .switcher { width:calc(100% - 1rem); max-height:78dvh; margin:max(1rem,env(safe-area-inset-top)) auto auto; }
    .search { gap:.55rem; padding:.65rem .7rem; }
    input { font-size:1rem; }
    .escape { min-height:32px; min-width:32px; }
    .result { min-height:42px; gap:.45rem; }
    .detail { max-width:38%; }
  }
</style>
