<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { MediaQuery, SvelteSet } from 'svelte/reactivity';
  import { conversationHeartbeatMs, developmentProjectName, formatMessageText, messageLimit, searchQueryLimit } from '@pipal/core/contracts';
  import type { Delegation, ConversationPatch, ConversationSearchResult, ConversationSnapshot, ConversationSummary, ModelInfo, AgentInfo, ThinkingLevel, WorkspaceChoice } from '@pipal/core/contracts';
  import type { ProviderStatus } from './lib/ChatGPTLogin.svelte';
  import ContextMeter from './lib/ContextMeter.svelte';
  import type CommandSwitcher from './lib/CommandSwitcher.svelte';
  import type { SwitcherItem } from './lib/CommandSwitcher.svelte';
  import ComposerInput from './lib/ComposerInput.svelte';
  import SidebarChatActions from './lib/SidebarChatActions.svelte';
  import SidebarResizer from './lib/SidebarResizer.svelte';
  import AppearancePicker from './lib/AppearancePicker.svelte';
  import type { AccessMode } from './lib/passkey';
  import Mark from './lib/Mark.svelte';
  import ExtensionSlot from './lib/ExtensionSlot.svelte';
  import { installedModules, loadUiExtensions, UiRegistry } from './lib/load-ui-extensions';
  import { readDisabledExtensions } from './lib/extension-preferences';
  import { isUiCommandAvailable, type UiContext } from './lib/ui-extensions';
  import WorkspacePicker from './lib/WorkspacePicker.svelte';
  import WorkspaceApproval from './lib/WorkspaceApproval.svelte';
  import WebArtifact from './lib/WebArtifact.svelte';
  import { locationOptions, workspaceLabel, workspaceSettingsKey, preferredProject, rememberProject, projectAccess } from './lib/workspace-choice';
  import RuntimePicker from './lib/RuntimePicker.svelte';
  import Icon from './lib/Icon.svelte';
  import TranscriptView from './lib/TranscriptView.svelte';
  import SentMessage from './lib/SentMessage.svelte';
  import DelegateTranscript from './lib/DelegateTranscript.svelte';
  import { Transcript } from './lib/transcript.svelte';
  import { watchConversation } from './lib/watch-conversation';
  import { api, ApiError, request, setUnauthorizedHandler } from './lib/api';
  import { describeRunError, describeStoppedResponse } from './lib/status-text';
  import { createScrollFollower } from './lib/scroll-follow';
  import { addAttachment, draftTextFiles, readAttachment, uploadAttachments, type Draft, type DraftSettings } from './lib/attachments';
  import { Drafts, messageDigest } from './lib/drafts';
  import { lazyDialog } from './lib/lazy-dialog';
  import './workspace.css';

  const loadSettings = lazyDialog(() => import('./lib/Settings.svelte'));
  const loadCommandSwitcher = lazyDialog(() => import('./lib/CommandSwitcher.svelte'));
  const loadSessionDetails = lazyDialog(() => import('./lib/SessionDetails.svelte'));
  const loadRoutines = lazyDialog(() => import('./lib/Routines.svelte'));
  const loadAccess = lazyDialog(() => import('./lib/Access.svelte'));
  const loadChatGPTLogin = lazyDialog(() => import('./lib/ChatGPTLogin.svelte'));

  let stage = $state<'loading'|'locked'|'ready'|'unavailable'>('loading');
  let error = $state('');
  let passkeyMode = $state(false);
  let loginOptions = $state.raw<Promise<AccessMode>>();
  let provider = $state<ProviderStatus>({ enabled: false, connected: false });
  let showLogin = $state(false);
  let panel = $state<'settings' | 'workspace-settings' | 'session' | 'switcher' | 'all-routines' | 'routines' | 'schedule' | null>(null);
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K';
  let switcher = $state<ReturnType<typeof CommandSwitcher>>();
  let appearancePicker = $state<ReturnType<typeof AppearancePicker>>();
  let runtimePicker = $state<ReturnType<typeof RuntimePicker>>();
  function openProvider() {
    showLogin = true;
  }
  const expandedDelegates = new SvelteSet<string>();
  const cancellingDelegates = new SvelteSet<string>();
  const removingSteers = new SvelteSet<string>();
  let catalogRequest = 0;
  let agentRequest = 0;
  function catalogRequests(next?: ProviderStatus) {
    return [api<ModelInfo[]>('models'), api<AgentInfo>('agent'), next ?? api<ProviderStatus>('providers/openai/status')] as const;
  }
  async function refreshCatalog(next?: ProviderStatus) {
    const requestId = ++catalogRequest;
    const metadataRequest = ++agentRequest;
    const currentRequest = () => requestId === catalogRequest && stage === 'ready';
    const result = await Promise.all(catalogRequests(next)).catch(error => { if (currentRequest()) throw error; });
    if (!result || !currentRequest()) return;
    const wasDefault = model === (agent?.model ?? '');
    [catalog, , provider] = result;
    if (metadataRequest === agentRequest) agent = result[1];
    if (!selected) {
      const nextModel = wasDefault || !activeModel ? (agent?.model ?? '') : model;
      const level = compatibleLevel(nextModel, thinkingLevel);
      if (nextModel !== model || level !== thinkingLevel) {
        draftSettings = { ...draftSettings, model: nextModel, thinkingLevel: level };
        if (drafts.has('')) updateDraft(draft);
      }
    }
  }
  let catalog = $state.raw<ModelInfo[]>([]);
  let agent = $state.raw<AgentInfo>();
  let managedWorkspaces = $derived(!!agent?.locations);
  // Pin the workspace choice, including no workspace, across create retries.
  let defaultLocation = $derived<WorkspaceChoice | undefined>(managedWorkspaces ? agent?.defaultLocation ?? 'none' : undefined);
  let rows = $state<ConversationSummary[]>([]);
  let chat = $state.raw(new Transcript());
  let current = $derived(chat.snapshot);
  let selected = $state('');
  let draftSettings = $state<DraftSettings>({
    model: '', thinkingLevel: null
  });
  let rowsById = $derived(new Map(rows.map(row => [row.id, row])));
  let selectedRow = $derived(rowsById.get(selected));
  let { model, thinkingLevel, project, location: workspaceChoice } = $derived(selectedRow ?? draftSettings);
  let activeProjects = $derived(projectAccess(agent, workspaceChoice));
  let locations = $derived(selected ? [] : locationOptions(agent?.locations, workspaceChoice));
  let unavailableReason = $derived.by(() => {
    if (!workspaceChoice || workspaceChoice === 'none') return '';
    // The stream verifies the pinned identity even when an open tab has older workspace settings.
    if (selected && !selectedRow?.workspaceUnavailable) return '';
    const destination = agent?.locations?.find(item => item.id === workspaceChoice);
    if (!destination && (!selected || agent?.locations)) return 'disabled';
    if (selected || destination?.unavailable) return 'unavailable';
    return '';
  });
  let draftYolo = $derived(!unavailableReason && (workspaceChoice ? !!activeProjects : !!agent?.workspace)
    && (draftSettings.yolo ?? agent?.defaultYolo ?? false));
  let yolo = $derived(selected ? selectedRow?.yolo : draftYolo);
  let activeModel = $derived(catalog.find(item => item.id === model));
  let archived = $state(false);
  let chatSearch = $state('');
  let drawer = $state(false);
  const mobileSidebar = new MediaQuery('(max-width: 760px)');
  let visibility = $state<DocumentVisibilityState>();
  const waiting = new SvelteSet<string>();
  let sidebarWidth = $state(260);
  let title = $state<string>();
  let renaming = $derived(title !== undefined);
  const drafts = new Drafts();
  let draft: Draft = $derived(drafts.get(selected) ?? { text: '', attachments: [] });
  let loadingFiles = $state(false);
  let uploading = $state(false);
  let attachments = $derived(draft.attachments);
  let hasBinary = $derived(attachments.some(file => file.kind === 'upload'));
  let needsVision = $derived(!activeModel?.supportsImages && attachments.some(file =>
    file.kind === 'upload' && file.mimeType.startsWith('image/')));
  let textFiles = $derived(draftTextFiles(attachments));
  let fileLength = $derived(formatMessageText('', textFiles).length);
  let prompt = $derived(draft.text.trim());
  // The prompt and the first file are separated by a blank line when both are present.
  let messageLength = $derived(prompt.length + fileLength + (prompt && fileLength ? 2 : 0));
  let busy = $state(false);
  let connection = $state('Connecting');
  let follow = $state(true);
  let followsTranscript = createScrollFollower(72);
  let transcript = $state<HTMLDivElement>(null!);
  let composer = $state<HTMLTextAreaElement>(null!);
  let sidebar = $state<HTMLElement>(null!);
  let menuButton = $state<HTMLButtonElement>(null!);
  let closeButton = $state<HTMLButtonElement>(null!);
  let titleInput = $state<HTMLInputElement>(null!);
  let heading = $state<HTMLHeadingElement>(null!);
  let stopWatching: ReturnType<typeof watchConversation> | undefined;
  // Keep the draft (including the retry key) intact until the POST is acknowledged.
  // This preview never enters the stream replica, paging, or message links.
  let outgoing = $state.raw<{ text: string; files: string[]; previousUser?: string; messageId?: string }>();
  let latestUser = $derived(current?.messages.findLast(item => item.role === 'user')?.id);
  // The stream can deliver the committed message before the POST returns.
  let preview = $derived(outgoing && (outgoing.messageId || latestUser === outgoing.previousUser) ? outgoing : undefined);
  $effect(() => {
    if (!outgoing?.messageId || visibility !== 'visible') return;
    // A half-open stream can otherwise leave an accepted send invisible until the heartbeat timeout.
    const timer = window.setTimeout(() => stopWatching?.resync(), 1000);
    return () => window.clearTimeout(timer);
  });
  let epoch = $state(0);
  // Resolves when the selected chat's first snapshot arrives.
  let shown = Promise.withResolvers<void>();
  let messageJump: symbol | undefined;
  let chatQuery = $derived(chatSearch.trim());
  let today = $state(new Date().setHours(0, 0, 0, 0));
  let searchResults = $state.raw<ConversationSearchResult[]>([]);
  let searchStatus = $state<'loading' | 'ready' | 'error'>('loading');
  let searchRevision = $state(0);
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
    if (stage !== 'ready' || visibility !== 'visible' || (mobileSidebar.current && !drawer)) return;
    const signal = getAbortSignal();
    let timer: number;
    async function refresh() {
      try {
        const list = await request<ConversationSummary[]>('conversations/awaiting-approval', { signal });
        if (signal.aborted) return;
        waiting.clear();
        for (const row of list) {
          waiting.add(row.id);
          if (!rowsById.has(row.id)) remember(row);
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
    if (!query || stage !== 'ready') return;
    // Refresh an open search after a persisted entry or rename, including changes received over SSE.
    void searchRevision;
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
  let running = $derived(current?.status === 'running');
  let steering = $derived(current?.steering);
  let hasConversation = $derived(!!current);
  let chatArchived = $derived(!!current?.archived);
  const delegationNotice = (child: Delegation) => {
    const names = child.approvals?.map(item => item.name).join(', ');
    return names ? [`${child.title} needs approval for ${names}.`] : [];
  };
  // Text-only deltas retain both arrays, so they need no new approval announcement.
  let liveTools = $derived(current?.liveTools);
  let delegations = $derived(current?.delegations);
  let approvalNotice = $derived((liveTools ?? []).flatMap(({ name, approval }) =>
    approval ? [`Approval needed for ${name}.`] : [])
    .concat((delegations ?? []).flatMap(delegationNotice)).join(' '));
  let responseStatus = $derived(current?.status === 'stopped' ? describeStoppedResponse(delegations) :
    current?.status === 'idle' && current.resumableRunId ? describeRunError('turn limit') :
    current?.status === 'failed' && !current.error ? 'Response failed' : '');
  // A run that reached its time limit failed with an error. A run the user stopped has none.
  let runError = $derived(current?.error ? describeRunError(current.error, current.failureReason) : '');
  let composingDisabled = $derived(busy || !!outgoing || (!!selected && !current));
  let controlsDisabled = $derived(composingDisabled || running);
  let missingFiles = $derived(attachments.some(file => file.kind === 'missing'));
  let invalidProject = $derived(!selected && activeProjects?.canCreateProjects && !developmentProjectName.test(project ?? ''));
  let canSend = $derived(!composingDisabled && (!running || (!!steering && !attachments.length)) && !chatArchived
    && !loadingFiles && !needsVision && !missingFiles && !invalidProject && (!!selected || !unavailableReason)
    && (messageLength > 0 || hasBinary) && messageLength <= messageLimit);

  type Action = { label: string; command?: string; available?: boolean; run: () => void | Promise<void> };
  let hostExtensions = $state.raw<readonly string[]>();
  let hostRequest: AbortController | undefined;
  async function refreshHostExtensions() {
    if (stage !== 'ready') return;
    hostRequest?.abort();
    hostRequest = new AbortController();
    const { signal } = hostRequest;
    try {
      const names = await api<string[]>('extensions', 'GET', undefined, signal);
      if (!signal.aborted) hostExtensions = names;
    } catch (error) {
      // A failed refresh leaves the last known list and any open extension panels intact.
      if (!signal.aborted) handleUnauthorized(error);
    }
  }
  $effect(() => {
    if (stage !== 'ready' || !uiRegistry.usesHostExtensions) return;
    void refreshHostExtensions();
    return () => {
      hostRequest?.abort();
      hostExtensions = undefined;
    };
  });
  let uiContext: UiContext = $derived.by(() => {
    const stamp = epoch;
    return {
      uiExtensions: uiRegistry.ids,
      hostExtensions, refreshHostExtensions,
      conversationId: selected || null, model, modelInfo: activeModel, thinkingLevel, draft: draft.text,
      canEditDraft: stage === 'ready' && !busy && !chatArchived && (!selected || hasConversation),
      setDraft(text) {
        if (stamp !== epoch || !uiContext.canEditDraft) return;
        drawer = false;
        updateDraft({ ...draft, text });
        void tick().then(() => { if (stamp === epoch) composer?.focus({ preventScroll: true }); });
      }
    };
  });
  let builtInActions: Action[] = $derived([
    { label: 'New chat', command: '/new', available: !busy, run: newChat },
    { label: 'Open settings', command: '/settings', run: () => { panel = 'settings'; } },
    { label: 'Open appearance', run: () => appearancePicker?.open() },
    { label: 'Focus message box', available: !chatArchived && !busy, run: () => composer.focus() },
    { label: 'Choose model', command: '/model', available: !controlsDisabled, run: () => runtimePicker?.open('model') },
    { label: 'Choose reasoning effort', command: '/effort', available: !!activeModel?.reasoning && !controlsDisabled, run: () => runtimePicker?.open('thinking') },
    { label: 'Show session info', command: '/session', run: () => { panel = 'session'; } },
    { label: 'Manage routines', command: '/routines', available: hasConversation, run: () => { panel = 'routines'; } },
    { label: 'Schedule message', command: '/schedule', available: hasConversation && !chatArchived, run: () => { panel = 'schedule'; } },
    { label: 'ChatGPT connection', command: '/login', run: openProvider },
    { label: 'Rename conversation', command: '/rename', available: hasConversation && !busy && !renaming, run: startRename },
    { label: chatArchived ? 'Restore conversation' : 'Archive conversation', command: '/archive',
      available: hasConversation && !busy && !running, run: () => change({ archived: !chatArchived }) },
    { label: 'Stop response', available: running, run: stop }
  ]);
  const uiModules = installedModules();
  const installedExtensions = Object.keys(uiModules).sort();
  const initialPreferences = document.documentElement.dataset.disabledExtensions;
  const disabledAtLoad = initialPreferences ? new Set<string>(JSON.parse(initialPreferences)) : readDisabledExtensions(installedExtensions);
  const extensionsLoading = loadUiExtensions(
    untrack(() => builtInActions.flatMap(action => action.command ? [action.command] : [])), uiModules, disabledAtLoad
  );
  let uiRegistry = $state.raw(new UiRegistry());
  let actions: Action[] = $derived([...builtInActions, ...uiRegistry.commands.map(entry => ({
    label: entry.label, command: entry.command, available: isUiCommandAvailable(entry, uiContext),
    run: async () => {
      const stamp = epoch;
      try { await entry.run(uiContext); }
      catch (e) { if (stamp === epoch) report(e); }
    }
  }))]);
  let slashCommands = $derived(actions.flatMap(action => action.command && action.available !== false
    ? [{ command: action.command, label: action.label, run: () => executeCommand(action) }] : [])
    .sort((a, b) => a.command.localeCompare(b.command)));
  const chatDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
  const chatTimestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  let switcherItems = $derived.by(() => {
    const items: SwitcherItem[] = [];
    if (!busy) {
      for (const row of rows) {
        items.push({ id: 'chat:' + row.id, group: 'Chats', label: row.title,
          detail: [row.id === selected ? 'Current' : '', row.archived ? 'Archived' : '', chatDate.format(row.createdAt)].filter(Boolean).join(' · '),
          run: () => choose(row) });
      }
    }
    for (const action of actions) {
      if (action.available === false) continue;
      items.push({ id: 'action:' + (action.command ?? action.label), group: 'Actions',
        label: action.label, detail: action.command, run: action.run });
    }
    return items;
  });
  async function searchExtensions(query: string): Promise<SwitcherItem[]> {
    const results = await Promise.all(uiRegistry.search.map(async ({ id, search }) => {
      try {
        return (await search(query, uiContext)).map(item => ({
          ...item, id: id + ':' + item.id, group: 'Extensions' as const
        }));
      } catch (error) {
        console.error('Could not search extension ' + id, error);
        return [];
      }
    }));
    return results.flat();
  }

  async function launch(item: SwitcherItem) {
    drawer = false;
    await tick();
    if (stage === 'ready') await item.run();
  }

  function reset() {
    if (current && selected) {
      if (approvalNotice) waiting.add(selected);
      else waiting.delete(selected);
    }
    ++epoch;
    messageJump = undefined;
    shown.resolve();
    loadingFiles = false;
    expandedDelegates.clear();
    stopWatching?.();
    stopWatching = undefined;
    outgoing = undefined;
    chat = new Transcript();
    selected = '';
    error = '';
    title = undefined;
    drawer = false;
    showLogin = false;
    panel = null;
    follow = true;
    followsTranscript = createScrollFollower(72);
  }
  function lock(options?: Promise<AccessMode>) {
    loginOptions = options;
    ++catalogRequest;
    reset();
    chatSearch = '';
    drafts.clear();
    waiting.clear();
    rows = [];
    stage = 'locked';
  }
  function isUnauthorized(e: unknown): e is ApiError & { status: 401 } {
    return e instanceof ApiError && e.status === 401;
  }
  const handleUnauthorized = setUnauthorizedHandler(e => {
    if (!isUnauthorized(e)) return false;
    // A rejected token leaves the current sign-in form and its options in place.
    if (stage !== 'locked') lock();
    error = e.message;
    return true;
  });
  function report(e: unknown) {
    if (!handleUnauthorized(e)) error = e instanceof Error ? e.message : 'Could not reach Pipal.';
  }
  function remember(s: ConversationSummary) {
    const {id,title,archived,model,thinkingLevel,createdAt,yolo,project,location,workspaceUnavailable,workspaceRevision} = s;
    const summary = {id,title,archived,model,thinkingLevel,createdAt,yolo,project,location,workspaceUnavailable,workspaceRevision};
    const row = rowsById.get(id);
    if (row && (row.workspaceRevision ?? 0) > (workspaceRevision ?? 0)) return;
    if (row) Object.assign(row, summary);
    else rows = [summary, ...rows].sort((a,b) => b.createdAt - a.createdAt);
  }
  async function bootstrap() {
    error = '';
    const options = api<AccessMode>('access');
    try {
      let access: AccessMode;
      [catalog, agent, provider, rows, access] = await Promise.all([
        ...catalogRequests(), api<ConversationSummary[]>('conversations'), options
      ]);
      passkeyMode = access.mode === 'passkey';
      uiRegistry = await extensionsLoading;
      drafts.restore();
      stage = 'ready';
      restoreLocation(true);
      const prefetch = () => {
        void Promise.allSettled([loadSettings(), loadCommandSwitcher(), loadRoutines(), loadSessionDetails()]);
      };
      if ('requestIdleCallback' in window) window.requestIdleCallback(prefetch);
      else setTimeout(prefetch, 0);
    } catch (e) {
      if (isUnauthorized(e)) lock(options);
      else { stage = 'unavailable'; report(e); }
    }
  }
  onMount(() => {
    void bootstrap();
    const dayTimer = window.setInterval(() => { today = new Date().setHours(0, 0, 0, 0); }, 60_000);
    return () => {
      window.clearInterval(dayTimer);
      ++epoch;
      stopWatching?.();
    };
  });
  async function login(token:string) {
    try { await api('session','POST',{token:token.trim()}); await bootstrap(); } catch(e) { report(e); }
  }
  async function logout() {
    try {
      await api('session','DELETE');
    } catch(e) {
      if (!isUnauthorized(e)) throw e;
    }
    lock();
  }
  async function setDrawer(open: boolean) {
    drawer = open;
    await tick();
    (open ? closeButton : menuButton)?.focus();
  }
  function workspaceKeys(event: KeyboardEvent) {
    if (stage !== 'ready' || showLogin || (panel && panel !== 'switcher') || event.isComposing || event.keyCode === 229) return;
    if (!panel && event.target instanceof Element && event.target.closest('dialog')) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (!event.repeat) {
        if (panel === 'switcher') {
          if (switcher) switcher.dismiss();
          else panel = null;
        }
        else panel = 'switcher';
      }
      return;
    }
    if (panel === 'switcher') {
      if (!switcher && event.key === 'Escape') {
        event.preventDefault();
        panel = null;
      }
      return;
    }
    if (!drawer) {
      if (renaming && !busy && event.key === 'Escape'
        && event.target instanceof HTMLElement && event.target.closest('form.rename')) {
        event.preventDefault();
        void cancelRename();
      }
      return;
    }
    if (event.key === 'Escape') {
      if (sidebar.querySelector(':popover-open')) return;
      event.preventDefault();
      void setDrawer(false);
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
  async function startRename() {
    if (!current || busy) return;
    title = current.title;
    await tick();
    titleInput.focus();
    titleInput.select();
  }
  async function cancelRename() {
    title = undefined;
    await tick();
    heading?.focus();
  }
  const basePath = import.meta.env.BASE_URL;
  const chatsPath = basePath + 'chats/';
  function chatPath(id: string) {
    return chatsPath + (id ? encodeURIComponent(id) : 'new');
  }
  function writeLocation(id: string, view: boolean, replace = false, hash = '') {
    const defaultView = rowsById.get(id)?.archived ?? false;
    let path = chatPath(id);
    if (view !== defaultView) path += view ? '?view=archived' : '?view=recent';
    if (location.pathname + location.search === path) return;
    window.history[replace ? 'replaceState' : 'pushState'](null, '', path + hash);
  }
  function restoreLocation(initial = false) {
    if (stage !== 'ready') return;
    const path = location.pathname.replace(/\/$/, '');
    const home = path === basePath.slice(0, -1) || path === basePath + 'index.html';
    let row: ConversationSummary | undefined;
    if (home) {
      let saved: string | null = null;
      try { saved = sessionStorage.getItem('pipal.current:v2'); } catch { /* Storage is optional. */ }
      row = rowsById.get(saved ?? '') ?? rows.find(item => !item.archived);
    } else {
      row = path.startsWith(chatsPath) ? rowsById.get(path.slice(chatsPath.length)) : undefined;
    }
    const missing = !home && path !== chatPath('') && !row;
    const view = new URLSearchParams(location.search).get('view');
    const filter = !missing && (view === 'archived' || (view !== 'recent' && !!row?.archived));
    const id = row?.id ?? '';
    if (initial || selected !== id || missing) {
      if (id) select(id);
      else openDraft(!initial);
    }
    drawer = false;
    showLogin = false;
    panel = null;
    archived = filter;
    const hash = row && !home ? location.hash : '';
    writeLocation(id, filter, true, hash);
    const message = /^#message-([1-9]\d*\.\d+)$/.exec(hash);
    // Limit automatic paging for links that may no longer point to a message.
    if (message) void viewMessage(message[1], performance.now() + 30_000);
    else messageJump = undefined;
    if (missing) error = 'Conversation not found.';
  }
  function toggleArchiveFilter() {
    archived = !archived;
    writeLocation(selected, archived);
  }
  async function choose(row: Pick<ConversationSummary, 'id' | 'archived'>) {
    const fromDrawer = drawer;
    archived = row.archived;
    writeLocation(row.id, archived);
    if (row.id !== selected) select(row.id);
    else drawer = false;
    await tick();
    if (fromDrawer || row.archived) heading?.focus({ preventScroll: true });
    else composer?.focus({ preventScroll: true });
  }
  function openChatLink(event: MouseEvent, row: ConversationSummary) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!busy) void choose(row);
  }
  async function returnToComposer(id: string, trigger: Element | null) {
    await tick();
    if (id === selected && !drawer && stage === 'ready'
      && (document.activeElement === document.body || document.activeElement === trigger)) {
      composer?.focus({ preventScroll: true });
    }
  }
  function compatibleLevel(modelId: string, level?: ThinkingLevel | null) {
    return level && catalog.find(item => item.id === modelId)?.thinkingLevels?.includes(level) ? level : null;
  }
  function openDraft(refresh = true) {
    reset();
    archived = false;
    chatSearch = '';
    const saved = drafts.get('')?.settings;
    const model = agent?.model ?? '';
    const settings: DraftSettings = saved ?? { model, thinkingLevel: compatibleLevel(model, agent?.thinkingLevel) };
    const location = settings.location ?? defaultLocation;
    draftSettings = { ...settings, location, project: settings.project ?? preferredProject(agent, location) };
    if (refresh && managedWorkspaces) void refreshAgent(epoch, true);
    try { sessionStorage.removeItem('pipal.current:v2'); } catch { /* Storage is optional. */ }
  }
  function chooseWorkspace(location: WorkspaceChoice, name?: string) {
    if (selected) {
      void saveConversation(selected, { location, project: name, workspaceRevision: selectedRow?.workspaceRevision ?? 0 });
    } else if (location !== workspaceChoice) changeLocation(location, name);
    else if (name !== undefined) void change({ project: name });
  }
  function changeLocation(location: WorkspaceChoice, name?: string) {
    if (location === workspaceChoice) return;
    if (workspaceChoice && activeProjects?.canCreateProjects && project && developmentProjectName.test(project)) {
      rememberProject(project, workspaceChoice);
    }
    draftSettings = { ...draftSettings, location, project: name ?? preferredProject(agent, location),
      yolo: draftSettings.yolo === false ? false : undefined };
    updateDraft(draft);
    error = '';
  }
  function newChat() {
    writeLocation('', false);
    openDraft();
    void tick().then(() => composer?.focus({ preventScroll: true }));
  }
  function scrollToLatest() {
    messageJump = undefined;
    transcript.scrollTop = transcript.scrollHeight;
    // A reader can scroll before the programmatic scroll event arrives.
    followsTranscript(transcript);
    follow = true;
  }
  let transcriptHeight: number | undefined;
  function resizeTranscript(height: number) {
    if (transcriptHeight !== undefined && height !== transcriptHeight && selected && transcript && follow) scrollToLatest();
    transcriptHeight = height;
  }
  function reachedMessage(snapshot: ConversationSnapshot | undefined, messageId: string) {
    // Entry IDs increase even if a very busy run pushes the input out of the latest page.
    const tail = snapshot?.messages.at(-1);
    return tail && Number(tail.id.split('.')[0]) >= Number(messageId.split('.')[0]);
  }
  function select(id:string, initial?:ConversationSnapshot) {
    reset(); const stamp = epoch;
    selected = id; connection = 'Connecting';
    try { sessionStorage.setItem('pipal.current:v2',id); } catch { /* Storage is optional. */ }
    const first = shown = Promise.withResolvers();
    function apply(s:ConversationSnapshot) {
      if (outgoing?.messageId && reachedMessage(s, outgoing.messageId)) outgoing = undefined;
      chat.apply(s, !follow); remember(s); first.resolve();
      if (follow) void tick().then(() => {
        if (stamp === epoch && follow && transcript) scrollToLatest();
      });
    }
    const bound = initial ?? rowsById.get(id);
    if (bound?.project) rememberProject(bound.project, bound.location);
    if (initial) apply(initial);
    stopWatching = watchConversation(id, next => {
      connection = 'Connected';
      apply(next);
    }, () => { connection = 'Reconnecting'; },
    () => { connection = 'Disconnected'; error = 'Reload to use this server version.'; },
    () => void refreshAgent(stamp));
  }
  // Preserve a composed draft's displayed destination across changes from other browsers.
  async function refreshAgent(stamp: number, applyDefault = false) {
    const requestId = ++agentRequest;
    try {
      const list = await api<AgentInfo>('agent');
      if (stamp !== epoch || requestId !== agentRequest || stage !== 'ready') return;
      const previous = draftSettings.location;
      const followDefault = !drafts.has('') && (applyDefault || (previous === defaultLocation && !unavailableReason));
      agent = list;
      if (selected) return; // Pinned chats receive workspace changes on their existing stream.
      const location = followDefault ? defaultLocation : previous;
      const sameLocation = location === previous;
      const project = (sameLocation ? draftSettings.project : undefined) ?? preferredProject(agent, location);
      if (!sameLocation || project !== draftSettings.project) {
        draftSettings = { ...draftSettings, location, project,
          yolo: sameLocation || draftSettings.yolo === false ? draftSettings.yolo : undefined };
        if (drafts.has('')) updateDraft(draft);
      }
    } catch (e) {
      if (stamp === epoch && requestId === agentRequest && (applyDefault || isUnauthorized(e))) report(e);
    }
  }
  async function workspaceChanged() {
    try { localStorage.setItem(workspaceSettingsKey, crypto.randomUUID()); } catch { /* Storage is optional. */ }
    await refreshAgent(epoch, true);
  }
  function checkWorkspace() {
    if (stage === 'ready' && managedWorkspaces) void refreshAgent(epoch);
  }
  async function executeCommand(action: Action) {
    if (action.available === false) { error = action.command + ' is unavailable here.'; return; }
    if (!selected && action.command !== '/new' && draftSettings.yolo !== undefined) {
      updateDraft({ text: '', attachments: [] });
    } else drafts.delete(selected);
    error = '';
    await action.run();
  }
  function updateDraft(next: Draft) {
    drafts.set(selected, selected ? next : { ...next, settings: { ...draftSettings } });
  }
  async function attachFiles(files: File[]) {
    if (!files.length || loadingFiles || busy || chatArchived) return;
    const stamp = epoch;
    loadingFiles = true; error = '';
    const staged = [...attachments];
    try {
      for (const file of files) {
        const added = await readAttachment(file);
        if (stamp !== epoch) return;
        addAttachment(staged, added, draft.text);
      }
      updateDraft({ ...draft, attachments: staged });
    } catch (e) { if (stamp === epoch) report(e); }
    finally { if (stamp === epoch) loadingFiles = false; }
  }
  function browserTimezone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; }
    catch { return undefined; }
  }
  async function send(event?:SubmitEvent) {
    event?.preventDefault();
    if (loadingFiles) return;
    let pending = draft;
    const text = prompt;
    const files = textFiles;
    const upload = hasBinary;
    const action = !attachments.length && actions.find(item => item.command === text);
    if (action) return executeCommand(action);
    if (!canSend) return;
    const steerId = steering?.inputId;
    busy = true; error = '';
    const trigger = document.activeElement;
    let id = selected;
    const workspaceRevision = managedWorkspaces ? selectedRow?.workspaceRevision ?? 0 : undefined;
    const stamp = epoch;
    // A retry may already be in the transcript. Steers belong to the queue until picked up.
    const input = { text, files: pending.attachments.map(file => file.name), previousUser: latestUser };
    if (!steerId && !pending.attempt) outgoing = input;
    void tick().then(() => { if (stamp === epoch && transcript) scrollToLatest(); });
    try {
      if (!id) {
        const title = (text || pending.attachments[0].name).split(/\r?\n/,1)[0].slice(0,72);
        // Keep the approval mode shown in the composer if another session changes the default.
        const settings = { ...draftSettings, yolo: draftYolo };
        const attempt = pending.creation;
        const sameBinding = attempt && attempt.project === settings.project && attempt.location === settings.location;
        const creation = sameBinding ? attempt : { ...settings, title, autoTitle: true, requestId: crypto.randomUUID() };
        pending = { ...pending, creation };
        drafts.set('', pending);
        let result = await api<ConversationSnapshot>('conversations','POST',creation);
        if (result.workspaceRevision) {
          if (drafts.get('') !== pending) return;
          remember(result);
          drafts.set('', { ...pending, creation: undefined });
          throw new Error('The original chat changed workspaces. Review it in the sidebar or send again to start a new chat.');
        }
        const opened = result.project;
        // Managed locations refresh their project list on opening a draft. Older hosts expose one shared list.
        if (opened && !result.location && agent?.canCreateProjects && agent.projects && !agent.projects.includes(opened)) {
          agent = { ...agent, projects: [...agent.projects, opened] };
        }
        if (drafts.get('') !== pending) return;
        id = result.id;
        // A lost create reply still names the original chat if the user changes their selections before retrying.
        const changed = creation.model !== settings.model ||
          creation.thinkingLevel !== settings.thinkingLevel || !!creation.yolo !== settings.yolo;
        if (changed || (result.yolo && !settings.yolo)) {
          const patch = changed ? { model: settings.model, thinkingLevel: settings.thinkingLevel, yolo: settings.yolo }
            : { yolo: false };
          result = await api<ConversationSnapshot>('conversations/' + id, 'PATCH', { ...patch, workspaceRevision });
          if (drafts.get('') !== pending) return;
        }
        pending = { text: pending.text, attachments: pending.attachments };
        drafts.set(id, pending); drafts.delete('');
        if (stamp === epoch) {
          archived = false;
          writeLocation(id, false, true);
          select(id, result);
          outgoing = input;
        } else remember(result);
      }
      let ids: string[] = [];
      if (upload) {
        uploading = true;
        ids = await uploadAttachments(pending.attachments, () => {
          if (drafts.get(id) === pending) drafts.set(id, pending);
        });
        uploading = false;
      }
      const message = { text, ...(files.length && { textFiles: files }), ...(ids.length && { attachmentIds: ids }) };
      const digest = await messageDigest(message);
      if (drafts.get(id) !== pending) return;
      // Keep the original target and timezone across retries, even after a reload.
      const attempt = pending.attempt?.digest === digest ? pending.attempt
        : { digest, requestId: crypto.randomUUID(), timezone: browserTimezone(), steerId };
      // An edited, previously unconfirmed draft gets a fresh request ID.
      if (pending.attempt && pending.attempt !== attempt && !steerId && selected === id) outgoing = input;
      pending = { ...pending, attempt };
      drafts.set(id, pending);
      const receipt = await api<{ messageId?: string }>('conversations/'+id+'/messages','POST',
        { ...message, workspaceRevision, requestId: attempt.requestId, timezone: attempt.timezone, steerId: attempt.steerId });
      if (selected === id && receipt.messageId && !reachedMessage(current, receipt.messageId)) {
        outgoing = { ...input, messageId: receipt.messageId };
      }
      if (drafts.get(id) === pending) drafts.delete(id);
    } catch(e) {
      if (e instanceof ApiError && drafts.get(id) === pending) {
        if (e.status === 409 && pending.attempt) drafts.set(id, { ...pending, attempt: undefined });
        if (e.status === 400 && !id) drafts.set(id, { ...pending, creation: undefined });
      }
      if (!id && e instanceof ApiError && e.status !== 401 && workspaceChoice) await refreshAgent(stamp);
      report(e);
    } finally {
      if (outgoing === input) outgoing = undefined;
      uploading = false; busy = false; await returnToComposer(id, trigger);
    }
  }
  async function change(patch:ConversationPatch) {
    if (!selected) {
      if (patch.location !== undefined) return changeLocation(patch.location);
      if (patch.model) {
        draftSettings.model = patch.model;
        draftSettings.thinkingLevel = compatibleLevel(patch.model, thinkingLevel);
      } else if (patch.thinkingLevel !== undefined) draftSettings.thinkingLevel = patch.thinkingLevel;
      else if (patch.project !== undefined) {
        draftSettings.project = patch.project;
        if (activeProjects?.projects?.includes(patch.project)) rememberProject(patch.project, workspaceChoice);
      }
      else if (patch.yolo !== undefined) draftSettings.yolo = patch.yolo;
      if (patch.project !== undefined || patch.yolo !== undefined || drafts.has('')) updateDraft(draft);
      return;
    }
    if (patch.yolo !== undefined && managedWorkspaces) patch.workspaceRevision = selectedRow?.workspaceRevision ?? 0;
    await saveConversation(selected, patch);
  }
  async function saveConversation(id: string, patch: ConversationPatch) {
    const editingHeader = renaming && id === selected && patch.title !== undefined;
    const before = current;
    busy = true; error = '';
    try {
      const result = await api<ConversationSnapshot>('conversations/'+id,'PATCH',patch);
      if (id !== selected || current === before || patch.location !== undefined) remember(result);
      if (patch.location !== undefined && result.project) rememberProject(result.project, result.location);
      if (id === selected) {
        if (patch.archived !== undefined) {
          archived = result.archived;
          writeLocation(id, archived, true);
        }
        if (editingHeader) title = undefined;
      } else if (chatQuery) {
        searchRevision++;
      }
      return true;
    } catch(e) { report(e); return false; } finally {
      busy = false;
      if (editingHeader && id === selected && !drawer) {
        await tick();
        if (renaming) titleInput?.focus();
        else heading?.focus();
      }
    }
  }
  // A second message link can be opened while the first is still paging.
  let loadingHistory: Promise<void> | undefined;
  function loadOlder() {
    return loadingHistory ??= prependHistory().finally(() => loadingHistory = undefined);
  }
  async function prependHistory() {
    const cursor = chat.before;
    if (!cursor || busy) return;
    const stamp = epoch;
    const id = selected; busy = true;
    try {
      const page = await chat.fetchEarlier(id, cursor);
      if (stamp !== epoch) return;
      const height = transcript.scrollHeight;
      chat.prepend(page, cursor);
      await tick();
      if (stamp !== epoch) return;
      transcript.scrollTop += transcript.scrollHeight-height;
      followsTranscript(transcript);
    } catch(e) { if (stamp === epoch) report(e); } finally { busy = false; }
  }
  async function openChatRoutines(row: Pick<ConversationSummary, 'id' | 'archived'>) {
    await choose(row);
    panel = 'routines';
  }
  // A routine's run waits for a workspace decision. The request shows at the end of its chat, on the tool that made it
  // or on the delegate call of the child task that waits.
  async function openRoutineApproval(row: Pick<ConversationSummary, 'id' | 'archived'>) {
    panel = null;
    const chosen = choose(row);
    const stamp = epoch;
    const opened = shown.promise;
    await chosen;
    await opened;
    await tick();
    if (stamp !== epoch) return;
    scrollToLatest();
    // The dialog that held the focused button is gone, so focus moves to the request.
    const card = transcript.querySelector<HTMLElement>('section[aria-label="Workspace approval"]');
    if (!card) return;
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
  }
  // Schedule message takes the composer's text, which should then not be sent as well.
  function clearScheduledDraft(id: string, text: string) {
    const saved = drafts.get(id);
    if (saved?.text === text) drafts.set(id, { ...saved, text: '' });
  }
  async function viewMessage(id: string, deadline = Infinity) {
    const stamp = epoch;
    const jump = messageJump = Symbol(id);
    const currentJump = () => stamp === epoch && jump === messageJump;
    panel = null; follow = false; error = '';
    // Both a direct link and View in chat can arrive before the first snapshot.
    await shown.promise;
    await tick();
    if (loadingHistory) await loadingHistory;
    const anchor = () => document.getElementById('message-' + id);
    // Message IDs are entry.index. The cursor is the largest remaining entry ID.
    const entry = Number(id.split('.')[0]);
    while (currentJump() && !anchor()) {
      const before = chat.before;
      if (!before || entry > before || performance.now() >= deadline) break;
      await loadOlder();
      if (chat.before && chat.before >= before) break;
    }
    if (!currentJump()) return;
    messageJump = undefined;
    const target = anchor();
    if (target) {
      target.scrollIntoView({ block: 'center' });
      follow = followsTranscript(transcript);
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.animate([{ outline: '2px solid var(--pipal-accent)' }, { outline: '2px solid transparent' }], 1900);
    } else {
      scrollToLatest();
      error ||= chat.before && entry <= chat.before ? 'Could not show that message. Load earlier messages to find it.'
        : 'Could not show that message in this chat.';
      composer?.focus({ preventScroll: true });
    }
  }
  async function removeSteer(submission: string) {
    const id = selected, trigger = document.activeElement;
    error = '';
    removingSteers.add(submission);
    try { await api(`conversations/${id}/steering/${submission}`, 'DELETE'); }
    catch (e) { if (selected === id || isUnauthorized(e)) report(e); }
    finally { removingSteers.delete(submission); await returnToComposer(id, trigger); }
  }
  async function stop() {
    if (current?.status !== 'running') return;
    const id = selected;
    const trigger = document.activeElement;
    const run = current?.runId;
    try { await api('conversations/'+id+'/stop' + (run ? '?runId=' + encodeURIComponent(run) : ''),'POST',{}); }
    catch(e) { report(e); }
    finally { await returnToComposer(id, trigger); }
  }
  async function cancelDelegation({ conversationId, assignmentId }: Delegation) {
    const id = selected;
    if (!id || !assignmentId || cancellingDelegates.has(assignmentId)) return;
    error = '';
    cancellingDelegates.add(assignmentId);
    try {
      await api(`conversations/${id}/delegations/${conversationId}/cancel`, 'POST', { assignmentId });
    } catch (cause) { if (selected === id || isUnauthorized(cause)) report(cause); }
    finally { cancellingDelegates.delete(assignmentId); }
  }
  async function resume() {
    const runId = current?.resumableRunId;
    if (!runId || controlsDisabled || chatArchived) return;
    const id = selected, trigger = document.activeElement;
    busy = true;
    error = '';
    try {
      await api('conversations/'+id+'/resume', 'POST', { runId });
      await tick();
      if (selected === id && transcript) scrollToLatest();
    } catch (e) { report(e); }
    finally { busy = false; await returnToComposer(id, trigger); }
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
        apply={chooseWorkspace} manage={() => panel = 'workspace-settings'} refresh={() => void refreshAgent(epoch)}/>
    {/key}
  {/if}
{/snippet}

{#snippet delegateActivity(child: Delegation, live: boolean, result?: string)}
  {@const { title: name, conversationId, assignmentId, status } = child}
  {@const expanded = expandedDelegates.has(conversationId)}
  {@const waiting = live && !!child.approvals?.length}
  <div class="delegation">
    <div class="delegation-head">
      <button type="button" aria-expanded={expanded} onclick={() => {
        if (expanded) expandedDelegates.delete(conversationId);
        else expandedDelegates.add(conversationId);
      }}><span class="disclosure"><Icon name="chevron"/></span><span class="delegate-title" title={name}>{name} transcript</span> <span class="delegate-status" class:attention={waiting}>· {waiting ? 'waiting for approval' : status}</span></button>
      {#if live && assignmentId && status !== 'stopping'}
        {#key assignmentId}
          <button class="delegate-cancel" type="button" aria-label={'Cancel task: ' + name} disabled={cancellingDelegates.has(assignmentId)} onclick={() => cancelDelegation(child)}>Cancel</button>
        {/key}
      {/if}
    </div>
    {#if expanded}
      {#key conversationId}
        <DelegateTranscript id={conversationId} {name} {live} failure={status === 'failed' ? result : undefined}/>
      {/key}
    {:else if waiting}
      <div class="delegate-approvals">
        {#each child.approvals ?? [] as { name, approval } (approval.taskId)}
          <WorkspaceApproval id={conversationId} {name} {approval}/>
        {/each}
      </div>
    {/if}
  </div>
  {#each child.artifacts ?? [] as artifact (artifact.id)}<WebArtifact {artifact}/>{/each}
{/snippet}

<svelte:window onfocus={checkWorkspace} onstorage={event => { if (event.key === workspaceSettingsKey) checkWorkspace(); }} onpopstate={() => restoreLocation()} onkeydown={workspaceKeys} onresize={() => {
  if (drawer && !menuButton?.getClientRects().length) drawer = false;
}} />
<svelte:document bind:visibilityState={visibility} />
<svelte:head><title>{currentTitle === undefined ? 'Pipal · A minimal, durable AI harness.' : currentTitle + ' · Pipal'}</title></svelte:head>

{#if stage === 'locked'}
  {#await loadAccess() then Access}
    <Access initial={loginOptions} {login} unlocked={bootstrap} {error} />
  {:catch}{@render dialogLoadError()}{/await}
{:else if stage !== 'ready'}
  <main class="waiting"><Mark /><p>{stage === 'loading' ? 'Opening workspace…' : error}</p>
  {#if stage === 'unavailable'}<button onclick={bootstrap}>Retry connection</button>{/if}</main>
{:else}
  <div class="shell" style:--sidebar-width={sidebarWidth + 'px'}>
    {#if drawer}<button class="scrim" aria-hidden="true" tabindex="-1" onclick={() => setDrawer(false)}></button>{/if}
    <aside data-pipal-region="sidebar" id="workspace-navigation" bind:this={sidebar} class:open={drawer}
      role={drawer ? 'dialog' : undefined} aria-modal={drawer || undefined} aria-label="Workspace navigation">
      <div class="sidebar-head">
        <div class="brand"><Mark size={26}/><strong>Pipal</strong></div>
        <button class="menu drawer-close" aria-label="Close navigation" bind:this={closeButton} onclick={() => setDrawer(false)}><Icon name="close" /></button>
      </div>
      <button class="sidebar-new" onclick={newChat} disabled={busy}><Icon name="plus" /> New chat</button>
      <button class="sidebar-routines" aria-label="All routines" aria-haspopup="dialog" disabled={busy}
        onclick={() => { drawer = false; panel = 'all-routines'; }}><Icon name="calendar"/> Routines</button>
      <div class="chat-search">
        <label for="chat-search"><Icon name="search" /></label>
        <input id="chat-search" type="search" aria-label="Search chats" title="Search titles and messages"
          placeholder="Search chats" maxlength={searchQueryLimit} bind:value={chatSearch}
          onkeydown={event => {
            if (event.key === 'Escape' && chatSearch && !event.isComposing) {
              event.preventDefault(); event.stopPropagation(); chatSearch = '';
            }
          }}/>
        <button class="sidebar-switcher" aria-haspopup="dialog" aria-label="Open quick switcher" title={'Quick switcher (' + shortcut + ')'}
          aria-keyshortcuts="Meta+K Control+K" onclick={() => panel = 'switcher'}><kbd>{shortcut}</kbd></button>
      </div>
      <nav id="sidebar-conversations" aria-label="Conversations" aria-busy={chatQuery && searchStatus === 'loading' ? true : undefined}>
        {#each historyGroups as group (group.label)}
          <h2 class="list-heading">{group.label}</h2>
          {#each group.rows as row (row.id)}
            <div class="chat-row">
              <a href={chatPath(row.id)} title={row.title} aria-current={row.id === selected ? 'page' : undefined}
                aria-disabled={busy || undefined} tabindex={busy ? -1 : undefined} onclick={event => openChatLink(event, row)}>
                <span class="nav-title">{row.title}</span>
                {#if row.id === selected && current ? approvalNotice : waiting.has(row.id)}
                  <span class="nav-approval">Needs approval</span>
                {/if}
                {#if (chatsByTitle.get(row.title)?.length ?? 0) > 1}
                  <time class="nav-time" datetime={new Date(row.createdAt).toISOString()}>{chatTimestamp.format(row.createdAt)}</time>
                {/if}
                {#if row.snippet}<span class="nav-snippet">{row.snippet}</span>{/if}
              </a>
              <SidebarChatActions {row} {busy} running={row.id === selected && running}
                routines={() => openChatRoutines(row)}
                save={patch => saveConversation(row.id, patch)} />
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
      <ExtensionSlot extensions={uiRegistry.sidebar} context={uiContext} />
      <div class="sidebar-foot">
        <button aria-controls="sidebar-conversations" onclick={toggleArchiveFilter}>
          <Icon name={archived ? 'chats' : 'archive'}/>{archived ? 'Back to recent' : 'Archived'}
        </button>
        <button aria-haspopup="dialog" onclick={() => panel = 'settings'}><Icon name="settings"/>Settings</button>
      </div>
      <SidebarResizer resize={width => { sidebarWidth = width; }} />
    </aside>
    <main class="work" class:new-conversation={!selected && !preview} inert={drawer}>
      <header data-pipal-region="header">
        <button class="menu" aria-label="Open navigation" aria-controls="workspace-navigation" aria-expanded={drawer} bind:this={menuButton} onclick={() => setDrawer(true)}><Icon name="menu" /></button>
        {#if renaming}
          <form class="rename" onsubmit={(e) => { e.preventDefault(); void change({title}); }}>
            <input aria-label="Conversation title" maxlength="160" required bind:this={titleInput} bind:value={title} readonly={busy}/>
            <button disabled={busy || !title?.trim()}>Save</button><button type="button" disabled={busy} onclick={cancelRename}>Cancel</button>
          </form>
        {:else if selected}
          {@render workspacePicker()}
          <h1 tabindex="-1" bind:this={heading} title={currentTitle === undefined ? undefined : currentTitle + ' · Double-click to rename'}
            ondblclick={startRename}>{currentTitle ?? 'Opening conversation…'}</h1>
        {/if}
        <ExtensionSlot extensions={uiRegistry.headerActions} context={uiContext} />
        <AppearancePicker bind:this={appearancePicker} extensions={uiRegistry.appearance} context={uiContext} />
      </header>
      <div class="thread-area">
        <div data-pipal-region="transcript" data-pipal-message-links class="transcript" bind:this={transcript}
          bind:clientHeight={null, resizeTranscript} onscroll={event => {
            // A queued scroll from the previous location must not resume following during a jump.
            if (!messageJump) follow = followsTranscript(event.currentTarget);
          }}>
          {#if !selected && !preview}
            <div data-pipal-region="welcome" class="welcome">
              <h1 data-pipal-region="welcome-title" class="welcome-title"><Mark size={38} />New conversation</h1>
              <ExtensionSlot extensions={uiRegistry.newConversation} context={uiContext} />
            </div>
          {:else}
            <div class="thread transcript-flow">
              {#if chat.before}<button disabled={busy} onclick={loadOlder}>Load earlier messages</button>{/if}
              <TranscriptView transcript={chat} {delegateActivity} connected={connection === 'Connected'} anchor/>
              {#if preview}
                <article class="user">
                  <SentMessage speaker="You" text={preview.text} pendingFiles={preview.files}
                    delivery={preview.messageId ? 'Sent' : 'Sending…'}/>
                </article>
              {/if}
            </div>
          {/if}
        </div>
        {#if selected && !follow}
          <button class="jump" title="Latest message" aria-label="Latest message" onclick={scrollToLatest}>
            <Icon name="down"/><span>Latest message</span>
          </button>
        {/if}
      </div>
      <footer class="dock"><div class="dock-inner">
        <div class:resume-status={current?.resumableRunId && !chatArchived}>
          {#if selected}
            <p class="connection-status" class:visually-hidden={connection === 'Connected' && !responseStatus} role="status">
              {connection === 'Connected' ? responseStatus || (connection + ' · ' + (current?.status ?? 'opening'))
                : connection === 'Disconnected' ? connection : connection + '…'}
            </p>
          {/if}
          {#if error || runError}<p role="alert" class="error">{error || runError}</p>{/if}
          {#if current?.resumableRunId && !chatArchived}
            <button type="button" disabled={controlsDisabled} onclick={resume}>Resume response</button>
          {/if}
        </div>
        {#if !busy && !error && draft.attempt}<p role="status">Delivery is unconfirmed. Check this chat before retrying.</p>{/if}
        {#if drafts.unsaved.has(selected)}<p role="status">This browser could not save your draft for reload.</p>{/if}
        {#if messageLength > messageLimit}<p role="alert" class="error">Shorten the message or remove a file to fit within 32,768 characters.</p>{/if}
        {#if needsVision}<p role="status" class="error">Choose an image-capable model or remove the image to send.</p>{/if}
        {#if unavailableReason && workspaceChoice}
          <p class="error" role="status">{workspaceLabel(workspaceChoice)} is {unavailableReason}.
            {#if selected}Restore access in Settings or switch workspaces beside the chat title.{:else if locations.length}Choose an available location in Runtime.{/if}
            <button type="button" onclick={() => panel = 'workspace-settings'}>{selected ? 'Open' : 'Review'} workspace settings</button>
          </p>
        {/if}
        {#if invalidProject}<p role="status" class="error">Choose a valid project name in runtime settings.</p>{/if}
        {#if steering?.queued.length}
          <div class="steering-queue" role="status">
            {#each steering.queued as { id, text } (id)}
              <p class="connection-status">
                <span id={'queued-' + id} title={text}>Queued · {text}</span>
                <button type="button" aria-label="Remove queued message" title="Remove queued message" aria-describedby={'queued-' + id}
                  disabled={removingSteers.has(id)} onclick={() => removeSteer(id)}><Icon name="close" /></button>
              </p>
            {/each}
          </div>
        {/if}
        {#if steering && attachments.length}<p role="status" class="connection-status">Files can be sent once this response finishes.</p>{/if}
        <form data-pipal-region="composer" class="composer" onsubmit={send}
          ondragover={event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
          ondrop={event => {
            if (!event.dataTransfer?.types.includes('Files')) return;
            event.preventDefault();
            void attachFiles(Array.from(event.dataTransfer.files));
          }}>
          <ComposerInput bind:element={composer} draft={outgoing && !outgoing.messageId ? { text: '', attachments: [] } : draft}
            update={updateDraft} {loadingFiles} {uploading} steering={!!steering}
            supportsImages={!!activeModel?.supportsImages} onfiles={attachFiles} commands={slashCommands} {send} {busy} archived={chatArchived}>
            <RuntimePicker bind:this={runtimePicker} {agent} models={catalog} {activeModel} {model} {thinkingLevel} disabled={controlsDisabled}
              onopen={() => { if (provider.enabled) void refreshCatalog().catch(report); }}
              location={workspaceChoice === 'none' && !managedWorkspaces ? undefined : workspaceChoice} {locations} workspaceUnavailable={!!unavailableReason}
              {project} projectLocked={!!selected} {yolo} {change} usingChatGPTPlan={provider.connected && activeModel?.provider === 'openai'}/>
            {#if !selected}{@render workspacePicker()}{/if}
            <div class="extension-actions"><ExtensionSlot extensions={uiRegistry.composerActions} context={uiContext} /></div>
            <div class="send-controls">
              {#if current?.contextWindow}
                <ContextMeter window={current.contextWindow} model={current.model} lastFailure={current.lastCompactionFailure} openStats={() => panel = 'session'}/>
              {/if}
              {#if running}
                {#if steering && prompt && !attachments.length}
                  <button class="primary send steer" title="Queue for the next step" disabled={!canSend}>Steer</button>
                {/if}
                <button class="send stop" type="button" onclick={stop}><Icon name="stop" /> Stop response</button>
              {:else}<button class="primary send" aria-label="Send" title="Send" disabled={!canSend}><Icon name="send" /></button>{/if}
            </div>
          </ComposerInput>
        </form>
        {#if !selected && model === 'faux/faux-1'}
          <p class="echo-hint">Local echo repeats your message for testing.
            {#if provider.enabled && !provider.connected}<button type="button" onclick={openProvider}>Connect ChatGPT</button>{/if}
          </p>
        {/if}
      </div></footer>
    </main>
    <p class="visually-hidden" role="status">{approvalNotice}</p>
  </div>
  {#if panel === 'settings' || panel === 'workspace-settings'}
    {#await loadSettings() then Settings}
      <Settings initialSection={panel === 'workspace-settings' ? 'Workspace' : 'Account'}
        {installedExtensions} {disabledAtLoad} extensionErrors={uiRegistry.errors} unsavedDrafts={drafts.unsaved.size > 0}
        reattachFiles={[...drafts.values()].some(item => item.attachments.some(file => file.kind === 'text' || (file.kind === 'upload' && !file.uploadId)))}
        {workspaceChanged} {provider} {busy} {passkeyMode}
        {logout} {openProvider} close={() => panel = null}/>
    {:catch}{@render dialogLoadError()}{/await}
  {:else if panel === 'switcher'}
    {#await loadCommandSwitcher() then CommandSwitcher}
      <CommandSwitcher bind:this={switcher} items={switcherItems} {searchExtensions} {shortcut} select={launch} close={() => panel = null}/>
    {:catch}{@render dialogLoadError()}{/await}
  {:else if panel === 'session'}
    {#await loadSessionDetails() then SessionDetails}
      <SessionDetails id={selected} window={current?.contextWindow} {model} close={() => panel = null}/>
    {:catch}{@render dialogLoadError()}{/await}
  {:else if panel === 'all-routines' || ((panel === 'routines' || panel === 'schedule') && selected)}
    {#key panel}
      {#await loadRoutines() then Routines}
        <Routines id={panel === 'all-routines' ? '' : selected} title={selectedRow?.title ?? ''} archived={!!selectedRow?.archived}
          manageChat={group => openChatRoutines({ id: group.conversationId, archived: group.archived })}
          openChat={group => openRoutineApproval({ id: group.conversationId, archived: group.archived })}
          once={panel === 'schedule'} draft={draft.text} serviceChecks={!!agent?.routineServiceChecks} scheduled={clearScheduledDraft}
          {viewMessage} close={() => panel = null}/>
      {:catch}{@render dialogLoadError()}{/await}
    {/key}
  {/if}
  {#if showLogin}
    {#await loadChatGPTLogin() then ChatGPTLogin}
      <ChatGPTLogin initial={provider} updated={refreshCatalog} close={() => showLogin = false}/>
    {:catch}{@render dialogLoadError()}{/await}
  {/if}
{/if}
