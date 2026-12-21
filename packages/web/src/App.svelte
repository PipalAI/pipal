<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { requiresInteractiveSession, type ConversationSummary, type RoutineGroup } from '@pipal/core/contracts';
  import { onMissingUpdate } from './lib/watch-conversation';
  import { ChatWorkspace } from './lib/chat-workspace.svelte';
  import { switcherItems, type Action } from './lib/commands';
  import { createExtensions } from './lib/workspace-extensions.svelte';
  import { isUiCommandAvailable, type UiContext } from './lib/ui-extensions';
  import Composer from './lib/Composer.svelte';
  import ConversationThread from './lib/ConversationThread.svelte';
  import { workspaceLabel, workspaceSettingsKey } from './lib/workspace-choice';
  import CommandSwitcher, { type SwitcherItem } from './lib/CommandSwitcher.svelte';
  import Sidebar from './lib/Sidebar.svelte';
  import AppearancePicker from './lib/AppearancePicker.svelte';
  import type { AccessMode } from './lib/passkey';
  import Mark from './lib/Mark.svelte';
  import ExtensionSlot from './lib/ExtensionSlot.svelte';
  import WorkspacePicker from './lib/WorkspacePicker.svelte';
  import Icon from './lib/Icon.svelte';
  import { api, ApiError, setUnauthorizedHandler } from './lib/api';
  import { lazyDialog } from './lib/lazy-dialog';
  import './workspace.css';

  const loadSettings = lazyDialog(() => import('./lib/Settings.svelte'));
  const loadSessionDetails = lazyDialog(() => import('./lib/SessionDetails.svelte'));
  const loadRoutines = lazyDialog(() => import('./lib/Routines.svelte'));
  const loadAccess = lazyDialog(() => import('./lib/Access.svelte'));
  const loadChatGPTLogin = lazyDialog(() => import('./lib/ChatGPTLogin.svelte'));

  let showLogin = $state(false);
  let panel = $state<'settings' | 'workspace-settings' | 'session' | 'switcher' | 'all-routines' | 'routines' | 'schedule' | null>(null);
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K';
  let switcher = $state<ReturnType<typeof CommandSwitcher>>();
  let appearancePicker = $state<ReturnType<typeof AppearancePicker>>();
  const openProvider = () => { showLogin = true; };

  let stage = $state<'loading'|'locked'|'ready'|'unavailable'>('loading');
  let error = $state('');
  let passkeyMode = $state(false);
  let loginOptions = $state.raw<Promise<AccessMode>>();
  function lock(options?: Promise<AccessMode>) {
    loginOptions = options;
    workspace.clear();
    stage = 'locked';
  }
  const handleUnauthorized = setUnauthorizedHandler(cause => {
    if (!(cause instanceof ApiError && cause.status === 401)) return false;
    if (stage !== 'locked') lock();
    error = cause.message;
    return true;
  });
  const workspace = new ChatWorkspace(closePanels, handleUnauthorized);
  const { drafts, runtime, report, workspaceChanged } = workspace;
  let { active, busy, controlsDisabled, preview } = $derived(workspace);
  let { id: selected, current, running, archived: chatArchived, approvalNotice, delegations } = $derived(active);
  let { agent, provider, row: selectedRow, model, activeModel, thinkingLevel, location: workspaceChoice, project, draft } = $derived(runtime);
  let currentTitle = $derived(current?.title);
  let hasConversation = $derived(!!current);
  let drawer = $state(false);
  let visibility = $state<DocumentVisibilityState>();
  let sidebarWidth = $state(260);
  let shellWidth = $state(0);
  let thread = $state<ReturnType<typeof ConversationThread>>();
  let composer = $state<ReturnType<typeof Composer>>();
  let title = $state<string>();
  let titleInput = $state<HTMLInputElement>();
  let heading = $state<HTMLHeadingElement>();
  let sidebar = $state<ReturnType<typeof Sidebar>>();
  let menuButton = $state<HTMLButtonElement>(null!);

  $effect(() => {
    if (!drafts.unsaved.size) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  });

  $effect(() => {
    if (!active.accepted || visibility !== 'visible') return;
    return onMissingUpdate(active.watch?.resync);
  });

  let builtInActions: Action[] = $derived([
    { label: 'New chat', command: '/new', available: !busy, run: newChat },
    { label: 'Open settings', command: '/settings', run: () => { panel = 'settings'; } },
    { label: 'Open appearance', run: () => appearancePicker?.open() },
    { label: 'Focus message box', available: !chatArchived && !busy, run: () => composer?.focus() },
    { label: 'Choose model', command: '/model', available: !controlsDisabled, run: () => composer?.openRuntime('model') },
    { label: 'Choose reasoning effort', command: '/effort', available: !!activeModel?.thinkingLevels.length && activeModel.reasoning && !controlsDisabled, run: () => composer?.openRuntime('thinking') },
    { label: 'Show session info', command: '/session', run: () => { panel = 'session'; } },
    { label: 'Manage routines', command: '/routines', available: hasConversation, run: () => { panel = 'routines'; } },
    { label: 'Schedule message', command: '/schedule', available: hasConversation && !chatArchived && !!activeModel && !requiresInteractiveSession(activeModel.provider) && !runtime.draftModelChanged, run: () => { panel = 'schedule'; } },
    { label: 'ChatGPT connection', command: '/login', run: openProvider },
    { label: 'Rename conversation', command: '/rename', available: hasConversation && !busy && title === undefined, run: startRename },
    { label: chatArchived ? 'Restore conversation' : 'Archive conversation', command: '/archive',
      available: hasConversation && !busy && !running, run: () => workspace.change({ archived: !chatArchived }) },
    { label: 'Stop response', available: running, run: () => composer?.stop() }
  ]);
  const extensions = createExtensions(
    untrack(() => builtInActions.flatMap(action => action.command ? [action.command] : [])),
    () => stage === 'ready', handleUnauthorized
  );
  let uiRegistry = $derived(extensions.registry);
  let uiContext: UiContext = $derived.by(() => {
    const owner = active;
    return {
      uiExtensions: uiRegistry.ids,
      hostExtensions: extensions.host, refreshHostExtensions: extensions.refresh,
      conversationId: selected || null, model, modelInfo: activeModel, thinkingLevel, draft: draft.text,
      canEditDraft: stage === 'ready' && !busy && !chatArchived && (!selected || hasConversation),
      setDraft(text) {
        if (owner !== active || !uiContext.canEditDraft) return;
        drawer = false;
        runtime.updateDraft({ ...draft, text });
        void tick().then(() => { if (owner === active) composer?.focus(); });
      }
    };
  });
  let actions: Action[] = $derived([...builtInActions, ...uiRegistry.commands.map(entry => ({
    label: entry.label, command: entry.command, available: isUiCommandAvailable(entry, uiContext),
    run: async () => {
      const owner = active;
      try { await entry.run(uiContext); }
      catch (e) { if (owner === active) report(e); }
    }
  }))]);
  async function launch(item: SwitcherItem) {
    drawer = false;
    await tick();
    if (stage === 'ready') await item.run();
  }

  function closePanels(changed: boolean) {
    if (changed) title = undefined;
    drawer = false;
    showLogin = false;
    panel = null;
  }

  async function bootstrap() {
    error = '';
    const options = api<AccessMode>('access');
    try {
      const [access, rows] = await Promise.all([
        options, api<ConversationSummary[]>('conversations'), runtime.refreshCatalog(), extensions.load()
      ]);
      workspace.rows = rows;
      passkeyMode = access.mode === 'passkey';
      drafts.restore();
      stage = 'ready';
      workspace.restore(true);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) lock(options);
      else { stage = 'unavailable'; error = e instanceof Error ? e.message : 'Could not reach Pipal.'; }
    }
  }
  async function login(token: string) {
    try { await api('session', 'POST', { token: token.trim() }); await bootstrap(); }
    catch (e) { error = e instanceof Error ? e.message : 'Could not reach Pipal.'; }
  }
  async function logout() {
    try { await api('session', 'DELETE'); }
    catch (e) { if (!(e instanceof ApiError && e.status === 401)) throw e; }
    lock();
  }
  onMount(() => {
    void bootstrap();
    return () => {
      runtime.invalidate(true);
      active.close();
    };
  });
  async function setDrawer(open: boolean) {
    drawer = open;
    await tick();
    if (open) sidebar?.focusClose();
    else menuButton?.focus();
  }
  function workspaceKeys(event: KeyboardEvent) {
    if (stage !== 'ready' || showLogin || (panel && panel !== 'switcher') || event.isComposing || event.keyCode === 229) return;
    if (!panel && event.target instanceof Element && event.target.closest('dialog')) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (event.repeat) return;
      if (switcher) switcher.dismiss();
      else panel = 'switcher';
      return;
    }
    if (switcher) return;
    if (drawer) sidebar?.drawerKeys(event);
    else if (title !== undefined && !busy && event.key === 'Escape' && event.target instanceof Element && event.target.closest('form.rename')) {
      event.preventDefault();
      void finishRename();
    }
  }
  async function startRename() {
    if (!current || busy) return;
    title = current.title;
    await tick();
    titleInput?.focus();
    titleInput?.select();
  }
  async function finishRename(save = false) {
    const owner = active;
    if (save && !await workspace.saveConversation(selected, { title })) {
      if (owner === active) titleInput?.focus();
      return;
    }
    if (owner !== active) return;
    title = undefined;
    await tick();
    if (!drawer) heading?.focus();
  }

  async function choose(row: Pick<ConversationSummary, 'id' | 'archived'>, hash = '') {
    const fromDrawer = drawer;
    workspace.choose(row, hash);
    drawer = false;
    if (hash) return;
    await tick();
    if (fromDrawer || row.archived) heading?.focus({ preventScroll: true });
    else composer?.focus();
  }
  function newChat() {
    workspace.choose({ id: '', archived: false });
    void tick().then(() => composer?.focus());
  }
  function checkWorkspace() {
    if (stage === 'ready' && runtime.managed) void runtime.refreshAgent();
  }

  async function openChatRoutines(row: Pick<ConversationSummary, 'id' | 'archived'>) {
    await choose(row);
    panel = 'routines';
  }
  // Waiting runs link to the live approval. Other runs use the same message links as chat search.
  function openRoutineRun({ conversationId, archived }: RoutineGroup, messageId?: string) {
    panel = null;
    workspace.choose({ id: conversationId, archived }, messageId ? '#message-' + messageId : '');
    if (!messageId) workspace.jumpTo('approval');
  }
  // The editor may have changed the prompt. Only consume the original text-only draft.
  function clearScheduledDraft(id: string, source: typeof draft) {
    if (!source.attachments.length && drafts.get(id) === source) drafts.delete(id);
  }
</script>

{#snippet dialogLoadError()}
  <p role="alert">Pipal was updated. Reload to continue.</p>
{/snippet}

{#snippet workspacePicker()}
  {#if agent?.locations && workspaceChoice}
    {#key [selected, workspaceChoice, selectedRow?.workspaceRevision].join('-')}
      <WorkspacePicker {agent} location={workspaceChoice} {project} existing={!!selected}
        disabled={controlsDisabled || chatArchived} tasksRunning={!!delegations?.some(task => task.status === 'running' || task.status === 'waiting' || task.status === 'stopping')}
        apply={workspace.chooseWorkspace} manage={() => panel = 'workspace-settings'} refresh={() => void runtime.refreshAgent()}/>
    {/key}
  {/if}
{/snippet}

<svelte:window onfocus={() => { if (!active.watch?.refreshPending()) checkWorkspace(); }}
  onstorage={event => { if (event.key === workspaceSettingsKey) checkWorkspace(); }}
  onpopstate={() => { if (stage === 'ready') workspace.restore(); }} onkeydown={workspaceKeys} onresize={() => {
  if (drawer && !menuButton?.getClientRects().length) drawer = false;
}} />
<svelte:document bind:visibilityState={visibility} onbeforetogglecapture={event => {
  // Chromium can return focus to the composer but leave the caret in a closing dialog.
  if (event.newState !== 'closed' || !(event.target instanceof HTMLDialogElement)) return;
  const selection = document.getSelection();
  if (selection && event.target.contains(selection.anchorNode)) selection.removeAllRanges();
}} />
<svelte:head><title>{currentTitle === undefined ? 'Pipal · A minimal, durable AI harness.' : currentTitle + ' · Pipal'}</title></svelte:head>

{#if stage === 'locked'}
  {#await loadAccess() then Access}
    <Access initial={loginOptions} {login} unlocked={bootstrap} {error} />
  {:catch}{@render dialogLoadError()}{/await}
{:else if stage !== 'ready'}
  <main class="waiting"><Mark /><p>{stage === 'loading' ? 'Opening workspace…' : error}</p>
  {#if stage === 'unavailable'}<button onclick={bootstrap}>Retry connection</button>{/if}</main>
{:else}
  <div class="shell" bind:clientWidth={shellWidth} style:--sidebar-width={sidebarWidth + 'px'}>
    {#if !drawer && !busy && !(current ?? selectedRow)?.archived}
      <button class="skip-message" type="button" onclick={() => composer?.focus()}>Skip to message box</button>
    {/if}
    {#if drawer}<button class="scrim" aria-hidden="true" tabindex="-1" onclick={() => setDrawer(false)}></button>{/if}
    <Sidebar bind:this={sidebar} {workspace} {drawer} {shortcut} {shellWidth} documentVisible={visibility === 'visible'}
      {newChat} {choose} {openChatRoutines}
      close={() => setDrawer(false)} resize={width => { sidebarWidth = width; }}
      openPanel={name => { if (name === 'all-routines') drawer = false; panel = name; }}>
      <ExtensionSlot extensions={uiRegistry.sidebar} context={uiContext} />
    </Sidebar>
    <main class={['work', { 'new-conversation': !selected && !preview }]} inert={drawer}>
      <header data-pipal-region="header">
        <button class="menu" aria-label="Open navigation" aria-controls="workspace-navigation" aria-expanded={drawer} bind:this={menuButton} onclick={() => setDrawer(true)}><Icon name="menu" /></button>
        {#if title !== undefined}
          <form class="rename" onsubmit={(e) => { e.preventDefault(); void finishRename(true); }}>
            <input aria-label="Conversation title" maxlength="160" required bind:this={titleInput} bind:value={title} readonly={busy}/>
            <button disabled={busy || !title?.trim()}>Save</button><button type="button" disabled={busy} onclick={() => finishRename()}>Cancel</button>
          </form>
        {:else if selected}
          <h1 tabindex="-1" bind:this={heading} title={currentTitle === undefined ? undefined : currentTitle + ' · Double-click to rename'}
            ondblclick={startRename}>{currentTitle ?? 'Opening conversation…'}</h1>
          {@render workspacePicker()}
        {/if}
        <ExtensionSlot extensions={uiRegistry.headerActions} context={uiContext} />
        <AppearancePicker bind:this={appearancePicker} extensions={uiRegistry.appearance} context={uiContext} />
      </header>
      {#key active}
        <ConversationThread bind:this={thread} {workspace} onmissing={() => heading?.focus({ preventScroll: true })}>
          <div data-pipal-region="welcome" class="welcome">
            <h1 data-pipal-region="welcome-title" class="welcome-title"><Mark size={38} />New conversation</h1>
            <ExtensionSlot extensions={uiRegistry.newConversation} context={uiContext} />
          </div>
        </ConversationThread>
      {/key}
      <Composer bind:this={composer} {workspace} {actions} {workspacePicker} {openProvider}
        scrollToLatest={() => thread?.scrollToLatest()} openPanel={name => panel = name}>
        <ExtensionSlot extensions={uiRegistry.composerActions} context={uiContext} />
      </Composer>
    </main>
    <p class="visually-hidden" role="status">{approvalNotice}</p>
  </div>
  {#if panel === 'settings' || panel === 'workspace-settings'}
    {#await loadSettings() then Settings}
      <Settings initialSection={panel === 'workspace-settings' ? 'Workspace' : 'Account'}
        installedExtensions={extensions.installed} disabledAtLoad={extensions.disabled} extensionErrors={uiRegistry.errors} unsavedDrafts={drafts.unsaved.size > 0}
        reattachFiles={[...drafts.values()].some(item => item.attachments.some(file => file.kind === 'text' || (file.kind === 'upload' && !file.uploadId)))}
        {workspaceChanged} {provider} busy={busy || workspace.sending} {passkeyMode}
        {logout} {openProvider} close={() => panel = null}/>
    {:catch}{@render dialogLoadError()}{/await}
  {:else if panel === 'switcher'}
    <CommandSwitcher bind:this={switcher} items={switcherItems(actions, busy ? [] : workspace.rows, selected, choose)}
      searchExtensions={query => extensions.search(query, uiContext)} {shortcut} select={launch} close={() => panel = null}/>
  {:else if panel === 'session'}
    {#await loadSessionDetails() then SessionDetails}
      <SessionDetails id={selected} window={current?.contextWindow} {model} close={() => panel = null}/>
    {:catch}{@render dialogLoadError()}{/await}
  {:else if panel === 'all-routines' || ((panel === 'routines' || panel === 'schedule') && selected)}
    {#key panel}
      {#await loadRoutines() then Routines}
        <Routines id={panel === 'all-routines' ? '' : selected} title={selectedRow?.title ?? ''} archived={!!selectedRow?.archived}
          {activeModel} documentVisible={visibility === 'visible'}
          workspace={runtime.managed ? { revision: selectedRow?.workspaceRevision ?? 0, name: workspaceLabel(workspaceChoice ?? 'none', project) } : undefined}
          manageChat={group => openChatRoutines({ id: group.conversationId, archived: group.archived })}
          openChat={openRoutineRun}
          draft={panel === 'schedule' ? draft : undefined} serviceChecks={!!agent?.routineServiceChecks} scheduled={clearScheduledDraft}
          close={() => panel = null}/>
      {:catch}{@render dialogLoadError()}{/await}
    {/key}
  {/if}
  {#if showLogin}
    {#await loadChatGPTLogin() then ChatGPTLogin}
      <ChatGPTLogin initial={provider} updated={next => runtime.refreshCatalog(next)} close={() => showLogin = false}/>
    {:catch}{@render dialogLoadError()}{/await}
  {/if}
{/if}
