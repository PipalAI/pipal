<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { requiresInteractiveSession, type ModelInfo, type Routine, type RoutineGroup, type RoutineInput } from '@pipal/core/contracts';
  import type { Draft } from './attachments';
  import { api, ApiError, getUnauthorizedHandler, request } from './api';
  import Icon from './Icon.svelte';
  import RoutineEditor from './RoutineEditor.svelte';
  import { describeSchedule, formatRoutineTime } from './routine-schedule';
  import { describeRoutineRun } from './status-text';

  let { id, title, activeModel, archived, documentVisible, workspace, draft, serviceChecks, close, manageChat, openChat, scheduled }: {
    id: string; title: string; activeModel?: ModelInfo; archived: boolean; documentVisible: boolean;
    workspace?: { revision: number; name: string }; draft?: Draft; serviceChecks: boolean; close: () => void;
    manageChat: (group: RoutineGroup) => void;
    openChat: (group: RoutineGroup, messageId?: string) => void;
    scheduled: (id: string, draft: Draft) => void;
  } = $props();
  let interactiveOnly = $derived(requiresInteractiveSession(activeModel?.provider));
  const handleUnauthorized = getUnauthorizedHandler();
  let dialog: HTMLDialogElement;
  let heading: HTMLHeadingElement;
  // Keep the settings the user reviewed across retries, even if the chat stream reports a switch.
  type Editor = { id: string; initial?: Routine; draft?: Draft; expectedModel?: string; workspaceRevision?: number };
  function newRoutine(draft?: Draft): Editor {
    return { id: crypto.randomUUID(), draft, expectedModel: draft?.settings?.model ?? activeModel?.id, workspaceRevision: workspace?.revision };
  }
  let editor = $state.raw<Editor | undefined>(untrack(() => draft ? newRoutine(draft) : undefined));
  let groups = $state.raw<RoutineGroup[]>();
  let deleting = $state.raw<Routine>();
  let busy = $state(false);
  let dirty = $state(false);
  let error = $state.raw<Error>();
  let failedAction = $state<string>();
  let failedRow = $derived(error && !editor && groups?.[0]?.routines.find(item => item.id === failedAction));
  let conflict = $derived(error instanceof ApiError ? error.code : undefined);
  let stale = $state('');
  // Each change or Refresh fetches the list again.
  let fetches = $state(0);
  let path = $derived('conversations/' + id + '/routines');
  onMount(() => dialog.showModal());

  function report(e: unknown) {
    if (!handleUnauthorized(e)) error = e instanceof Error ? e : new Error('Could not reach Pipal.');
  }
  $effect(() => {
    if (editor || !documentVisible) return;
    void fetches;
    const chat = { conversationId: id, title, archived };
    const url = id ? path : 'routines';
    const signal = getAbortSignal();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function refresh() {
      try {
        const result = chat.conversationId
          ? [{ ...chat, routines: await request<Routine[]>(url, { signal }) }]
          : await request<RoutineGroup[]>(url, { signal });
        if (signal.aborted) return;
        // A refresh can push the focused action offscreen or detach its row while reordering.
        const focused = dialog.querySelector<HTMLElement>('section :focus, .foot :focus');
        const row = focused?.closest<HTMLElement>('[data-routine]');
        const top = focused?.offsetTop;
        groups = result.filter(group => group.routines.length);
        if (deleting && !groups[0]?.routines.some(confirmingDelete)) deleting = undefined;
        stale = ''; failures = 0;
        if (focused) {
          await tick();
          if (signal.aborted) return;
          if (document.activeElement === document.body) {
            if (focused.isConnected) focused.focus();
            else focusRoutine(row?.dataset.routine);
          } else if (document.activeElement === focused && focused.offsetTop !== top) focused.scrollIntoView({ block: 'nearest' });
        }
      } catch (e) {
        if (signal.aborted || handleUnauthorized(e)) return;
        stale = e instanceof Error ? e.message : 'Could not reach Pipal.';
        failures++;
      }
      // Only the per-chat list allows edits, so All routines can refresh more slowly.
      // A failed refresh tries again after a growing delay.
      const delay = failures ? Math.min(60_000, 1250 * 2 ** failures)
        : !chat.conversationId ? 30_000
        : groups?.[0]?.routines.some(item => item.lastRun?.status === 'running') ? 1500 : 5000;
      timer = setTimeout(refresh, delay);
    }
    void refresh();
    return () => clearTimeout(timer);
  });
  // Keyboard focus stays in the dialog: on a routine's Edit button, or on New routine once the routine is gone.
  function focusRoutine(routine?: string) {
    (dialog.querySelector<HTMLElement>(`[data-routine="${routine}"] .edit`) ?? dialog.querySelector<HTMLElement>('.foot button') ?? heading).focus();
  }
  function edit(initial?: Routine) {
    editor = initial ? { id: initial.id, initial } : newRoutine();
    error = undefined; deleting = undefined;
  }
  async function cancelEdit() {
    if (editor?.draft) return dialog.close();
    const routine = editor?.initial?.id;
    error = undefined; editor = undefined;
    await tick();
    focusRoutine(routine);
  }
  function confirmingDelete(item: Routine) {
    return deleting?.id === item.id && deleting.revision === item.revision;
  }
  // The confirmation replaces Delete. Focus moves to its Cancel, and back to Delete when it closes.
  async function setDeleteConfirmation(item: Routine, visible: boolean) {
    error = undefined;
    deleting = visible ? item : undefined;
    await tick();
    dialog.querySelector<HTMLElement>(`[data-routine="${item.id}"] .${visible ? 'keep' : 'delete'}`)?.focus();
  }
  // The server's copy shows at once. The refetch that follows drops any older poll still in flight.
  async function mutate(routine: string, action: () => Promise<Routine | undefined>) {
    if (busy) return false;
    const trigger = document.activeElement;
    busy = true; error = undefined;
    try {
      const result = await action();
      const current = groups?.[0]?.routines ?? [];
      const routines = !result ? current.filter(item => item.id !== routine)
        : current.some(item => item.id === result.id) ? current.map(item => item.id === result.id ? result : item) : [...current, result];
      groups = routines.length ? [{ conversationId: id, title, archived, routines }] : [];
      deleting = undefined; editor = undefined; fetches++;
      return true;
    } catch (e) {
      failedAction = editor ? undefined : routine;
      report(e);
      if (!editor && conflict === 'routine_revision_conflict') { deleting = undefined; fetches++; }
      return false;
    } finally {
      busy = false;
      // A control that the change disabled or removed leaves focus on the page.
      await tick();
      if (dialog?.open && !dialog.contains(document.activeElement)) {
        if (trigger instanceof HTMLElement && dialog.contains(trigger)) trigger.focus();
        else focusRoutine(routine);
      }
    }
  }
  async function save(input: RoutineInput) {
    if (!editor) return;
    const { id: routine, initial, draft, expectedModel, workspaceRevision } = editor;
    const chat = id;
    const saved = await mutate(routine, () => initial
      ? api<Routine>(path + '/' + routine, 'PUT', { ...input, revision: initial.revision })
      : api<Routine>(path, 'POST', { ...input, id: routine, expectedModel, workspaceRevision }));
    if (saved && draft) scheduled(chat, draft);
  }
  // After a conflicting change the editor keeps what was typed until the user reloads the routine as it is now.
  async function reload() {
    const routine = editor?.initial?.id;
    if (busy || !routine) return;
    busy = true;
    try {
      const current = (await api<Routine[]>(path)).find(item => item.id === routine);
      error = undefined;
      if (current) editor = { id: routine, initial: current };
      else { editor = undefined; error = new Error('This routine was deleted.'); }
    } catch (e) { report(e); }
    finally { busy = false; }
    await tick();
    if (!dialog?.open) return;
    if (!editor) focusRoutine();
    else dialog.querySelector<HTMLElement>('form input')?.focus();
  }
</script>

<dialog class="workspace-dialog routines" closedby="any" bind:this={dialog} aria-labelledby="routines-title"
  oncancel={event => { if (editor && dirty) event.preventDefault(); }}
  onclose={event => { if (event.currentTarget.isConnected && !event.currentTarget.open) close(); }}>
  <div class="heading"><span class="heading-icon"><Icon name="calendar"/></span><div class="heading-text">
    <h2 id="routines-title" tabindex="-1" bind:this={heading}>{!editor ? (id ? 'Routines' : 'All routines') : editor.initial ? 'Edit routine' : editor.draft ? 'Schedule message' : 'New routine'}</h2>
    {#if id}<p class="chat-title" title={title}>{title}</p>{/if}
  </div>
    <button class="dialog-close" aria-label="Close routines" onclick={() => { dialog.close(); close(); }}><Icon name="close"/></button>
  </div>
  {#if error && !failedRow}<div class="error" role="alert">{error.message}
    {#if conflict === 'routine_revision_conflict' && editor?.initial}
      <button disabled={busy} onclick={reload}>Reload routine</button>
    {:else if conflict === 'submission_conflict' && editor && activeModel && !interactiveOnly && editor.expectedModel !== activeModel.id}
      <button disabled={busy} onclick={() => {
        editor = { ...editor!, expectedModel: activeModel!.id };
        error = undefined;
      }}>Use {activeModel.name}</button>
    {:else if conflict === 'workspace_revision_conflict' && editor && workspace && editor.workspaceRevision !== workspace.revision}
      <button disabled={busy} onclick={() => {
        editor = { ...editor!, workspaceRevision: workspace!.revision };
        error = undefined;
      }}>Use {workspace.name}</button>
    {/if}
  </div>{/if}
  {#if stale && !editor}<div class="error" role="alert">{stale}
    <button onclick={() => { stale = ''; fetches++; }}>Refresh</button>
  </div>{/if}
  {#if editor}
    <!-- A reloaded routine starts a new editor, which compares its input with the routine as it is now. -->
    {#key editor.initial}
      <RoutineEditor initial={editor.initial} draft={editor.draft} {serviceChecks} {busy} bind:dirty {save} cancel={cancelEdit}/>
    {/key}
  {:else}
    {#if !groups && !stale}<p role="status">Loading routines…</p>
    {:else if groups?.length}
      {#each groups as group (group.conversationId)}
        <section class="routine-group">
          {#if !id}
            <button class="group-title" title={group.title} aria-label={'Manage routines in ' + group.title + (group.archived ? ' (archived)' : '')}
              onclick={() => manageChat(group)}>
              <Icon name="chats"/><span>{group.title}</span>{#if group.archived}<small>Archived</small>{/if}<Icon name="chevron"/>
            </button>
          {/if}
          <ul>
            {#each group.routines as item (item.id)}
              {const labelId = $derived('routine-' + group.conversationId + '-' + item.id)}
              <li data-routine={item.id}>
                <div class="routine-title"><h3 id={labelId}>{item.name}</h3>
                  {#if item.state === 'paused'}
                    <span class="state">Paused</span>
                  {:else if item.state === 'finished' && item.lastRun?.status !== 'running' && item.lastRun?.status !== 'waiting'}
                    <span class="state">Finished</span>
                  {/if}
                </div>
                <p class="schedule">{describeSchedule(item.schedule)}</p>
                {#if item.workspaceName}<p class="status">Workspace · {item.workspaceName}</p>{/if}
                {#if item.condition}
                  <p class="status">Watching {item.condition.name} · {item.condition.scope === 'user' ? 'User service' : 'System service'}</p>
                  {#if item.lastCheck}
                    <p class="status">Last check · {formatRoutineTime(item.lastCheck.checkedAt, item.schedule.timezone)} ·
                      {item.lastCheck.status === 'active' ? 'Active' : item.lastCheck.status === 'inactive' ? 'Inactive' : 'Status unavailable'}</p>
                  {/if}
                {/if}
                {#if item.nextRunAt !== null}
                  {const due = $derived(item.nextRunAt <= Date.now())}
                  <p class="status">{item.condition ? (due ? 'Check due' : 'Next check') : (due ? 'Due' : 'Next run')} · {formatRoutineTime(item.nextRunAt, item.schedule.timezone)}{due ? ' · waiting to start' : ''}</p>
                {/if}
                <!-- A waiting run's workspace request shows in its chat, on the request's tool or a delegated task. -->
                {#if item.lastRun}
                  {const run = $derived(item.lastRun)}
                  <p class="status">Last run · {formatRoutineTime(run.scheduledAt, item.schedule.timezone)} ·
                    {#if run.status === 'waiting'}
                      <strong class="waiting">{describeRoutineRun(run)}</strong>
                      <button class="message-link" aria-describedby={labelId} onclick={() => openChat(group)}>Open chat</button>
                    {:else}
                      {describeRoutineRun(run)}
                      {#if run.messageId}
                        <button class="message-link" aria-describedby={labelId} onclick={() => openChat(group, run.messageId)}>View in chat</button>
                      {/if}
                    {/if}
                  </p>
                {/if}
                {#if id}
                  {#if error && failedRow === item}<p class="error" role="alert">{error.message}</p>{/if}
                  <div class="actions">
                    {#if confirmingDelete(item)}
                      <span id={labelId + '-confirm'}>Delete this routine?</span>
                      <button class="keep" disabled={busy} aria-describedby={labelId + '-confirm'} onclick={() => setDeleteConfirmation(item, false)}>Cancel</button>
                      <button disabled={busy} aria-describedby={labelId + '-confirm'}
                        onclick={() => mutate(item.id, () => api(path + '/' + item.id + '?revision=' + item.revision, 'DELETE').then(() => undefined))}>Confirm delete</button>
                    {:else}
                      <button class="edit" disabled={busy} aria-describedby={labelId} onclick={() => edit(item)}>Edit</button>
                      {#if item.state !== 'finished'}
                        <button disabled={busy || ((archived || interactiveOnly) && item.state === 'paused')} aria-describedby={labelId}
                          onclick={() => mutate(item.id, () => api<Routine>(path + '/' + item.id, 'PATCH', { paused: item.state === 'active', revision: item.revision }))}>
                          {item.state === 'active' ? 'Pause' : 'Resume'}
                        </button>
                      {/if}
                      <button class="delete" disabled={busy} aria-describedby={labelId} onclick={() => setDeleteConfirmation(item, true)}>Delete</button>
                    {/if}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    {:else if groups}
      <p class="empty">{id ? 'No routines in this chat.' : 'No routines yet. Open a chat’s options and choose Routines to schedule a prompt.'}</p>
    {/if}
    {#if id}<div class="foot">
      {#if archived}<p>Restore this chat to schedule a prompt.</p>
      {:else if interactiveOnly}<p>Choose another model in Runtime to schedule prompts or resume a routine.</p>
      {:else}<button class="primary" disabled={busy} onclick={() => edit()}><Icon name="plus"/> New routine</button>{/if}
    </div>{/if}
  {/if}
</dialog>

<style>
  .routines { width:min(34rem,calc(100% - 2rem)); padding:1.25rem; border:1px solid var(--control-border);
    scroll-padding-block:.5rem; background:var(--pipal-background); box-shadow:0 16px 60px #0003; }
  .heading { display:flex; align-items:center; gap:.75rem; padding-bottom:1rem; margin-bottom:1rem; border-bottom:1px solid var(--line); }
  .heading-icon { display:grid; place-items:center; flex:none; width:2.35rem; height:2.35rem; border-radius:var(--radius);
    background:var(--tint); color:var(--pipal-accent); }
  .heading-icon :global(svg) { width:1.15rem; height:1.15rem; }
  .heading-text { flex:1; min-width:0; }
  h2,h3,p { margin:0; } h2 { font-size:1.12rem; line-height:1.3; letter-spacing:-.025em; }
  h3 { font-size:.9rem; overflow-wrap:anywhere; }
  .chat-title,.schedule,.status,.empty,.foot p { color:var(--muted); font-size:.8rem; }
  .chat-title { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; margin-top:.12rem; }
  .schedule,.status { margin-top:.3rem; overflow-wrap:anywhere; }
  .dialog-close { color:var(--muted); }
  .dialog-close:hover,.group-title:hover { color:var(--pipal-accent); background:var(--tint); }
  .group-title { display:flex; align-items:center; gap:.45rem; width:100%; padding:.5rem .6rem; border:0;
    background:var(--sidebar); text-align:start; font-size:.8rem; font-weight:600; }
  .group-title span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; }
  .group-title :global(svg) { flex:none; }
  .routine-group + .routine-group { margin-top:.8rem; }
  ul { list-style:none; margin:0; padding:0; }
  li { padding:.8rem .3rem; } li + li { border-top:1px solid var(--line); }
  .routine-title { display:flex; align-items:baseline; justify-content:space-between; gap:.75rem; }
  .state,.group-title small { color:var(--muted); font-size:.72rem; }
  .waiting { color:var(--pipal-foreground); font-weight:650; }
  .actions,.foot { display:flex; align-items:center; flex-wrap:wrap; gap:.4rem; }
  .actions { margin-top:.6rem; font-size:.78rem; }
  .actions button,.message-link { font-size:inherit; }
  .message-link { padding:0 .25rem; border:0; background:transparent; color:var(--pipal-accent); text-decoration:underline; text-underline-offset:.2em; }
  @media (pointer:coarse), (max-width:760px) {
    .actions button,.foot button,.message-link,.group-title,.dialog-close { min-height:44px; }
    .message-link { display:block; margin-inline-start:-.25rem; }
    .dialog-close { min-width:44px; }
  }
  .foot { margin-top:1rem; justify-content:flex-end; }
  .foot button { display:flex; align-items:center; gap:.4rem; }
  .error { margin:.6rem 0; }
  @media (max-width:760px) { .routines { width:100%; padding:1.25rem 1rem max(1rem,var(--dialog-bottom)); } }
</style>
