<script lang="ts">
  import { getAbortSignal, onMount, type Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { conversationHeartbeatMs, searchQueryLimit } from '@pipal/core/contracts';
  import type { ConversationSearchResult, ConversationSummary } from '@pipal/core/contracts';
  import { getUnauthorizedHandler, request } from './api';
  import { chatPath, type ChatWorkspace } from './chat-workspace.svelte';
  import Icon from './Icon.svelte';
  import Mark from './Mark.svelte';
  import SidebarChatActions from './SidebarChatActions.svelte';
  import SidebarResizer from './SidebarResizer.svelte';

  let { workspace, drawer, documentVisible, shortcut, newChat, choose, openChatRoutines, openPanel, close, resize, children }: {
    workspace: ChatWorkspace;
    drawer: boolean;
    documentVisible: boolean;
    shortcut: string;
    newChat: () => void;
    choose: (row: ConversationSummary) => void;
    openChatRoutines: (row: ConversationSummary) => void;
    openPanel: (name: 'settings' | 'all-routines' | 'switcher') => void;
    close: () => void;
    resize: (width: number) => void;
    children: Snippet;
  } = $props();

  const handleUnauthorized = getUnauthorizedHandler();
  const mobile = new MediaQuery('(max-width: 760px)');
  const chatTimestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  let sidebar: HTMLElement;
  let closeButton: HTMLButtonElement;
  let { active, archived, busy, rows, waiting } = $derived(workspace);
  let { id: selected, current, running, approvalNotice } = $derived(active);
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
  let visible: (ConversationSummary & { snippet?: string | null })[] = $derived(
    chatQuery ? searchResults : rows.filter(row => row.archived === archived)
  );
  let historyGroups = $derived.by(() => {
    if (chatQuery || archived) return [{ label: chatQuery ? 'Search results' : 'Archived', rows: visible }];
    return Array.from(Map.groupBy(visible, row => row.createdAt >= today ? 'Today' : 'Earlier'),
      ([label, rows]) => ({ label, rows }));
  });
  let chatsByTitle = $derived(Map.groupBy(visible, row => row.title));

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

  function openChatLink(event: MouseEvent, row: ConversationSummary) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!busy) choose(row);
  }

  export function focusClose() {
    closeButton.focus();
  }

  export function drawerKeys(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      if (sidebar.querySelector(':popover-open')) return;
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      const stops = Array.from(sidebar.querySelectorAll<HTMLElement>('button:enabled, input:enabled, a[href]:not([aria-disabled="true"])'))
        .filter(el => el.getClientRects().length);
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    }
  }
</script>

<aside data-pipal-region="sidebar" id="workspace-navigation" bind:this={sidebar} class:open={drawer}
  role={drawer ? 'dialog' : undefined} aria-modal={drawer || undefined} aria-label="Workspace navigation">
  <div class="sidebar-head">
    <div class="brand"><Mark size={26}/><strong>Pipal</strong></div>
    <button class="menu drawer-close" aria-label="Close navigation" bind:this={closeButton} onclick={close}><Icon name="close" /></button>
  </div>
  <button class="sidebar-new" onclick={newChat} disabled={busy}><Icon name="plus" /> New chat</button>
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
  <nav id="sidebar-conversations" aria-label="Conversations" aria-busy={chatQuery && searchStatus === 'loading' ? true : undefined}>
    {#each historyGroups as group (group.label)}
      <h2 class="list-heading">{group.label}</h2>
      {#each group.rows as row (row.id)}
        <div class="chat-row">
          <a href={chatPath(row.id)} title={row.title} aria-current={row.id === selected ? 'page' : undefined}
            aria-disabled={busy || undefined} tabindex={busy ? -1 : undefined} onclick={event => openChatLink(event, row)}>
            <span class="nav-title">{row.title}</span>
            {#if row.id === selected && selectedApproval !== undefined ? selectedApproval : waiting.has(row.id)}
              <span class="nav-approval">Needs approval</span>
            {/if}
            {#if (chatsByTitle.get(row.title)?.length ?? 0) > 1}
              <time class="nav-time" datetime={new Date(row.createdAt).toISOString()}>{chatTimestamp.format(row.createdAt)}</time>
            {/if}
            {#if row.snippet}<span class="nav-snippet">{row.snippet}</span>{/if}
          </a>
          <SidebarChatActions {row} {busy} running={row.id === selected && running}
            routines={() => openChatRoutines(row)}
            save={patch => workspace.saveConversation(row.id, patch)} />
        </div>
      {/each}
    {/each}
    {#if chatQuery}
      <p role="status" class:visually-hidden={visible.length > 0} class="nav-empty">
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
    <button aria-haspopup="dialog" onclick={() => openPanel('settings')}><Icon name="settings"/>Settings</button>
  </div>
  <SidebarResizer {resize} />
</aside>
