<script lang="ts">
  import { getAbortSignal, onMount, type Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { innerHeight } from 'svelte/reactivity/window';
  import { conversationHeartbeatMs, searchQueryLimit } from '@pipal/core/contracts';
  import type { ConversationPatch, ConversationSearchResult, ConversationSummary } from '@pipal/core/contracts';
  import { getUnauthorizedHandler, request } from './api';
  import { chatPath, type ChatWorkspace } from './chat-workspace.svelte';
  import { chatClock, chatDate, gregorian } from './dates';
  import Icon from './Icon.svelte';
  import Mark from './Mark.svelte';
  import SidebarChatActions from './SidebarChatActions.svelte';
  import SidebarResizer from './SidebarResizer.svelte';

  let { workspace, drawer, documentVisible, shortcut, shellWidth, newChat, choose, openChatRoutines, openPanel, close, resize, children }: {
    workspace: ChatWorkspace;
    drawer: boolean;
    documentVisible: boolean;
    shortcut: string;
    shellWidth: number;
    newChat: () => void;
    choose: (row: ConversationSummary, hash: string) => void;
    openChatRoutines: (row: ConversationSummary) => void;
    openPanel: (name: 'settings' | 'all-routines' | 'switcher') => void;
    close: () => void;
    resize: (width: number) => void;
    children: Snippet;
  } = $props();

  const handleUnauthorized = getUnauthorizedHandler();
  const mobile = new MediaQuery('(max-width: 760px)');
  const chatTimestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
  const dayAndTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
  let sidebar: HTMLElement;
  let closeButton: HTMLButtonElement;
  let settingsButton: HTMLButtonElement;
  let { active, archived, busy, rows, waiting } = $derived(workspace);
  let { id: selected, current, running, approvalNotice } = $derived(active);
  let newChatDraft = $derived(selected ? workspace.drafts.get('') : undefined);
  let hasDraft = $derived(newChatDraft && (newChatDraft.attachments.length || /\S/.test(newChatDraft.text)));
  let selectedApproval = $derived(current ? !!approvalNotice : undefined);
  let today = $state(new Date().setHours(0, 0, 0, 0));
  onMount(() => {
    const timer = window.setInterval(() => { today = new Date().setHours(0, 0, 0, 0); }, 60_000);
    return () => window.clearInterval(timer);
  });

  let chatQuery = $derived(workspace.search.trim());
  let searchResults = $state.raw<ConversationSearchResult[]>([]);
  let searchStatus = $state<'loading' | 'ready' | 'error'>('loading');
  let previousSearch = '';
  let lastSearchableEntry = $derived(current?.messages.at(-1)?.id);
  let currentTitle = $derived(current?.title);
  let visible: (ConversationSummary & Partial<ConversationSearchResult>)[] = $derived.by(() => {
    if (chatQuery) return searchResults;
    const pins: ConversationSummary[] = [];
    const recent: ConversationSummary[] = [];
    for (const row of rows) {
      if (row.archived !== archived) continue;
      if (!archived && row.pinnedAt !== undefined) pins.push(row);
      else recent.push(row);
    }
    return pins.length ? pins.sort((a, b) => b.pinnedAt! - a.pinnedAt!).concat(recent) : recent;
  });
  // Keep the full list for search and duplicate titles. Mount rows in batches, starting
  // when the sidebar first appears, and keep them when a phone drawer closes.
  const batchSize = 100;
  let limit = $state(0);
  $effect(() => {
    if (mobile.current && !drawer) return;
    // A viewport of 34px minimum-height links leaves the header and footer as a scroll buffer.
    const screen = Math.max(20, Math.ceil((innerHeight.current ?? 0) / 34));
    // Preserve the selected link within the first batch, even on a direct visit.
    const activeEnd = selected ? visible.slice(0, batchSize).findIndex(row => row.id === selected) + 1 : 0;
    limit = Math.max(limit, screen, archived || chatQuery ? batchSize : activeEnd);
  });
  function loadOnApproach({ currentTarget: nav }: { currentTarget: HTMLElement }) {
    if (limit < visible.length && nav.scrollHeight - nav.scrollTop - nav.clientHeight < 200) limit += batchSize;
  }

  function group(row: ConversationSummary) {
    if (chatQuery) return 'Search results';
    if (archived) return 'Archived';
    if (row.pinnedAt !== undefined) return 'Pinned';
    return row.createdAt >= today ? 'Today' : 'Earlier';
  }
  let duplicateFormat = $derived.by(() => {
    const titles = Map.groupBy(visible, row => row.title);
    if (titles.size === visible.length) return () => undefined;
    for (const [title, chats] of titles) if (chats.length === 1) titles.delete(title);
    const formats = new Map<string, Intl.DateTimeFormat>();
    return (row: ConversationSummary) => {
      // Compare across every batch, but format a title only once it appears.
      const chats = titles.get(row.title);
      if (!chats) return formats.get(row.id);
      titles.delete(row.title);
      const first = new Date(chats[0].createdAt);
      const start = first.setHours(0, 0, 0, 0);
      const end = first.setHours(24, 0, 0, 0);
      const sameDay = chats.every(row => row.createdAt >= start && row.createdAt < end);
      // Group by the fields a short label displays. Other calendars can have different month boundaries.
      const groups = Map.groupBy(chats, row => {
        const date = new Date(row.createdAt);
        if (sameDay) return date.getHours() * 60 + date.getMinutes();
        return gregorian ? date.getMonth() * 100 + date.getDate() : chatDate.format(date);
      });
      const short = sameDay ? clock : chatDate;
      for (const matches of groups.values()) {
        const format = matches.length === 1 ? short : sameDay ? chatClock : dayAndTime;
        for (const row of matches) formats.set(row.id, format);
      }
      return formats.get(row.id);
    };
  });

  $effect(() => {
    if (!documentVisible || (mobile.current && !drawer)) return;
    const signal = getAbortSignal();
    let timer: number;
    async function refresh() {
      try {
        const list = await request<ConversationSummary[]>('conversations/awaiting-approval', { signal });
        if (signal.aborted) return;
        waiting.clear();
        for (const row of list) {
          waiting.add(row.id);
          if (!workspace.byId.has(row.id)) workspace.remember(row);
        }
      } catch (e) {
        if (!signal.aborted) handleUnauthorized(e);
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, conversationHeartbeatMs);
    }
    void refresh();
    return () => window.clearTimeout(timer);
  });

  $effect(() => {
    const query = chatQuery;
    const key = (archived ? 'archived:' : 'recent:') + query;
    const changed = key !== previousSearch;
    previousSearch = key;
    if (changed) {
      searchResults = [];
      searchStatus = 'loading';
    }
    if (!query) return;
    // Refresh an open search after a persisted entry or rename, including changes received over SSE.
    void workspace.searchRevision;
    void lastSearchableEntry;
    void currentTitle;
    if (!changed && selected && currentTitle === undefined) return;
    const params = new URLSearchParams({ q: query, archived: String(archived) });
    const signal = getAbortSignal();
    const timer = setTimeout(async () => {
      try {
        const response = await request<{ results: ConversationSearchResult[] }>('conversations/search?' + params, { signal });
        if (!signal.aborted) {
          searchResults = response.results;
          searchStatus = 'ready';
        }
      } catch (e) {
        if (signal.aborted) return;
        searchStatus = 'error';
        handleUnauthorized(e);
      }
    }, 180);
    return () => clearTimeout(timer);
  });

  async function save(id: string, patch: ConversationPatch) {
    const saved = await workspace.saveConversation(id, patch);
    // Pinning leaves the ranking and snippets intact, so reuse the open search.
    if (saved && chatQuery && patch.pinned !== undefined) {
      const pinnedAt = workspace.byId.get(id)?.pinnedAt;
      searchResults = searchResults.map(hit => hit.id === id ? { ...hit, pinnedAt } : hit);
    }
    return saved;
  }

  function openChatLink(event: MouseEvent, row: ConversationSummary, hash: string) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!busy) choose(row, hash);
  }

  export function focusClose() {
    closeButton.focus();
  }

  export function drawerKeys(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      if (sidebar.querySelector(':popover-open')) return;
      event.preventDefault();
      close();
    } else if (event.key === 'Tab' && document.activeElement === (event.shiftKey ? closeButton : settingsButton)) {
      event.preventDefault();
      (event.shiftKey ? settingsButton : closeButton).focus();
    }
  }
</script>

<aside data-pipal-region="sidebar" id="workspace-navigation" bind:this={sidebar} class={{ open: drawer }}
  role={drawer ? 'dialog' : undefined} aria-modal={drawer || undefined} aria-label="Workspace navigation">
  <div class="sidebar-head">
    <div class="brand"><Mark size={26}/><strong>Pipal</strong></div>
    <button class="menu drawer-close" aria-label="Close navigation" bind:this={closeButton} onclick={close}><Icon name="close" /></button>
  </div>
  <button class="sidebar-new" onclick={newChat} disabled={busy} aria-describedby={hasDraft ? 'new-chat-draft' : undefined}>
    <Icon name="plus" /> New chat
    {#if hasDraft}<small id="new-chat-draft" aria-hidden="true">Draft</small>{/if}
  </button>
  <button class="sidebar-routines" aria-label="All routines" aria-haspopup="dialog" disabled={busy}
    onclick={() => openPanel('all-routines')}><Icon name="calendar"/> Routines</button>
  <div class="chat-search">
    <label for="chat-search"><Icon name="search" /></label>
    <input id="chat-search" type="search" aria-label="Search chats" title="Search titles and messages"
      placeholder="Search chats" maxlength={searchQueryLimit} bind:value={workspace.search}
      onkeydown={event => {
        if (event.key === 'Escape' && workspace.search && !event.isComposing) {
          event.preventDefault(); event.stopPropagation(); workspace.search = '';
        }
      }}/>
    <button class="sidebar-switcher" aria-haspopup="dialog" aria-label="Open quick switcher" title={'Quick switcher (' + shortcut + ')'}
      aria-keyshortcuts="Meta+K Control+K" onclick={() => openPanel('switcher')}><kbd>{shortcut}</kbd></button>
  </div>
  <nav id="sidebar-conversations" aria-label="Conversations" aria-busy={chatQuery && searchStatus === 'loading' ? true : undefined}
    onscroll={loadOnApproach} onfocusin={loadOnApproach}>
    {#each visible.slice(0, limit) as row, i (row.id)}
      {const heading = $derived(group(row))}
      {#if !i || heading !== group(visible[i - 1])}<h2 class="list-heading">{heading}</h2>{/if}
      {const format = $derived(duplicateFormat(row))}
      {const created = $derived(format && { label: format.format(row.createdAt), full: chatTimestamp.format(row.createdAt) })}
      {const hash = $derived(row.snippet && row.messageId ? '#message-' + row.messageId : '')}
      <div class="chat-row">
        <a href={chatPath(row.id) + hash} title={created ? row.title + '\n' + created.full : row.title} aria-current={row.id === selected ? 'page' : undefined}
          aria-disabled={busy || undefined} tabindex={busy ? -1 : undefined} onclick={event => openChatLink(event, row, hash)}>
          <span class="nav-heading">
            <span class="nav-title">{row.title}</span>
            {#if created}
              <time class="nav-time" datetime={new Date(row.createdAt).toISOString()} title={created.full}
                aria-label={created.full}>{created.label}</time>
            {/if}
          </span>
          {#if row.id === selected && selectedApproval !== undefined ? selectedApproval : waiting.has(row.id)}
            <span class="nav-approval">Needs approval</span>
          {/if}
          {#if row.snippet}<span class="nav-snippet">{row.snippet}</span>{/if}
        </a>
        <SidebarChatActions row={chatQuery && row.id === selected && current ? workspace.byId.get(row.id) ?? row : row}
          {busy} created={created?.full} running={row.id === selected && running}
          routines={() => openChatRoutines(row)}
          save={patch => save(row.id, patch)} />
      </div>
    {/each}
    {#if limit && visible.length > limit}
      <button onclick={() => limit += batchSize}>Show more chats</button>
    {/if}
    {#if chatQuery}
      <p role="status" class={['nav-empty', { 'visually-hidden': visible.length > 0 }]}>
        {searchStatus === 'loading' ? 'Searching…' : searchStatus === 'error' ? 'Could not search chats.'
          : !visible.length ? 'No matching chats.' : visible.length === 1 ? '1 matching chat.' : visible.length + ' matching chats shown.'}
      </p>
    {:else if !visible.length}
      <p class="nav-empty">{archived ? 'No archived conversations yet.' : 'No conversations yet.'}</p>
    {/if}
  </nav>
  {@render children()}
  <div class="sidebar-foot">
    <button aria-controls="sidebar-conversations" onclick={() => workspace.toggleArchiveFilter()}>
      <Icon name={archived ? 'chats' : 'archive'}/>{archived ? 'Back to recent' : 'Archived'}
    </button>
    <button bind:this={settingsButton} aria-haspopup="dialog" onclick={() => openPanel('settings')}><Icon name="settings"/>Settings</button>
  </div>
  <SidebarResizer {shellWidth} {resize} />
</aside>

<style>
  .sidebar-new small { margin-inline-start:auto; color:var(--muted); }
  .nav-heading { display:flex; align-items:baseline; gap:.5rem; }
  .nav-title { min-width:0; flex:1; }
  .nav-time { white-space:nowrap; font-variant-numeric:tabular-nums; }
  a:has(.nav-time) { scroll-margin-block-start:2rem; }
  a:focus-visible .nav-time::after {
    content:attr(title); position:absolute; z-index:1; inset-inline-end:0; inset-block-end:100%;
    max-width:100%; padding:.25rem .45rem; white-space:normal; pointer-events:none;
    color:var(--pipal-foreground); background:var(--surface); border:1px solid var(--control-border); border-radius:var(--radius-sm);
  }
</style>
