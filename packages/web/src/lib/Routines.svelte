<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import type { Routine, RoutineGroup, RoutineInput } from '@pipal/core/contracts';
  import { api, ApiError, request } from './api';
  import Icon from './Icon.svelte';
  import RoutineEditor from './RoutineEditor.svelte';
  import { describeSchedule, formatRoutineTime } from './routine-schedule';
  import { describeRoutineRun } from './status-text';

  let { id, title, archived, once, draft, serviceChecks, close, viewMessage, manageChat, openChat, scheduled, unauthorized }: {
    id: string; title: string; archived: boolean; once: boolean; draft: string; serviceChecks: boolean; close: () => void;
    manageChat: (group: RoutineGroup) => void; viewMessage: (id: string) => void;
    /** Shows the chat where a routine's run waits for a workspace decision. */
    openChat: (group: RoutineGroup) => void;
    scheduled: (id: string, prompt: string) => void; unauthorized: (error: ApiError) => void;
  } = $props();
  let dialog: HTMLDialogElement;
  let heading: HTMLHeadingElement;
  let oneOff = $state(untrack(() => once));
  let editor = $state<'list' | 'new' | 'edit'>(untrack(() => once) ? 'new' : 'list');
  let initial = $state.raw<Routine>();
  let creatingId = crypto.randomUUID();
  let groups = $state.raw<RoutineGroup[]>();
  let deleting = $state('');
  let busy = $state(false);
  let dirty = $state(false);
  let error = $state('');
  // The routine changed after the editor loaded it, so saving was refused and the editor offers to reload it.
  let conflict = $state(false);
  let stale = $state('');
  // Each change or Refresh fetches the list again.
  let fetches = $state(0);
  let path = $derived('conversations/' + id + '/routines');
  onMount(() => dialog.showModal());

  function report(e: unknown) {
    if (e instanceof ApiError && e.status === 401) unauthorized(e);
    else error = e instanceof Error ? e.message : 'Could not reach Pipal.';
  }
  $effect(() => {
    if (editor !== 'list') return;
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
        groups = result.filter(group => group.routines.length);
        stale = ''; failures = 0;
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof ApiError && e.status === 401) return unauthorized(e);
        stale = e instanceof Error ? e.message : 'Could not reach Pipal.';
        failures++;
      }
      // Only an open list needs to observe runs settling or another tab's changes. The list of every chat has no
      // actions, so it refreshes slowly. A failed refresh tries again after a growing delay.
      const running = groups?.some(group => group.routines.some(item => item.lastRun?.status === 'running'));
      timer = setTimeout(refresh, failures ? Math.min(60_000, 1250 * 2 ** failures) : !chat.conversationId ? 30_000 : running ? 1500 : 5000);
    }
    void refresh();
    return () => clearTimeout(timer);
  });
  // Keyboard focus stays in the dialog: on a routine's Edit button, or on New routine once the routine is gone.
  function focusRoutine(routine?: string) {
    (dialog.querySelector<HTMLElement>(`[data-routine="${routine}"] .edit`) ?? dialog.querySelector<HTMLElement>('.foot button') ?? heading).focus();
  }
  function edit(item?: Routine) {
    oneOff = false;
    initial = item; creatingId = crypto.randomUUID(); error = ''; conflict = false; deleting = '';
    editor = item ? 'edit' : 'new';
  }
  async function cancelEdit() {
    error = ''; conflict = false; editor = 'list';
    await tick();
    focusRoutine(initial?.id);
  }
  // The confirmation replaces Delete. Focus moves to its Cancel, and back to Delete when it closes.
  async function confirmDelete(routine: string) {
    deleting = routine;
    await tick();
    dialog.querySelector<HTMLElement>(`[data-routine="${routine}"] .keep`)?.focus();
  }
  async function keep() {
    const routine = deleting;
    deleting = '';
    await tick();
    dialog.querySelector<HTMLElement>(`[data-routine="${routine}"] .delete`)?.focus();
  }
  // The server's copy shows at once. The refetch that follows drops any older poll still in flight.
  async function mutate(routine: string, action: () => Promise<Routine | undefined>) {
    if (busy) return false;
    const trigger = document.activeElement;
    busy = true; error = ''; conflict = false;
    let done = false;
    try {
      const result = await action();
      const current = groups?.[0]?.routines ?? [];
      const routines = !result ? current.filter(item => item.id !== routine)
        : current.some(item => item.id === result.id) ? current.map(item => item.id === result.id ? result : item) : [...current, result];
      groups = routines.length ? [{ conversationId: id, title, archived, routines }] : [];
      deleting = ''; editor = 'list'; fetches++; done = true;
    } catch (e) {
      conflict = editor === 'edit' && e instanceof ApiError && e.status === 409 && e.code === 'routine_revision_conflict';
      report(e);
    }
    finally { busy = false; }
    // A control that the change disabled or removed leaves focus on the page.
    await tick();
    if (dialog?.open && !dialog.contains(document.activeElement)) {
      if (trigger instanceof HTMLElement && dialog.contains(trigger)) trigger.focus();
      else focusRoutine(routine);
    }
    return done;
  }
  async function save(input: RoutineInput) {
    const original = initial;
    const chat = id;
    // A replacement names the revision the editor loaded, so a change made since then is not overwritten.
    const saved = await mutate(original?.id ?? creatingId, () => original
      ? api<Routine>(path + '/' + original.id, 'PUT', { ...input, revision: original.revision })
      : api<Routine>(path, 'POST', { ...input, id: creatingId }));
    // Schedule message takes the composer's text, so sending it again would repeat it.
    if (saved && !original && oneOff) scheduled(chat, input.prompt);
  }
  // After a conflicting change the editor keeps what was typed until the user reloads the routine as it is now.
  async function reload() {
    const routine = initial?.id;
    if (busy || !routine) return;
    busy = true;
    try {
      const current = (await api<Routine[]>(path)).find(item => item.id === routine);
      error = ''; conflict = false;
      if (current) initial = current;
      else { editor = 'list'; error = 'This routine was deleted.'; }
    } catch (e) { report(e); }
    finally { busy = false; }
    await tick();
    if (!dialog?.open) return;
    if (editor === 'list') focusRoutine();
    else dialog.querySelector<HTMLElement>('form input')?.focus();
  }
</script>

<dialog class="workspace-dialog routines" closedby="any" bind:this={dialog} aria-labelledby="routines-title"
  oncancel={event => { if (editor !== 'list' && dirty) event.preventDefault(); }}
  onclose={event => { if (event.currentTarget.isConnected && !event.currentTarget.open) close(); }}>
  <div class="heading"><span class="heading-icon"><Icon name="calendar"/></span><div class="heading-text">
    <h2 id="routines-title" tabindex="-1" bind:this={heading}>{editor === 'list' ? (id ? 'Routines' : 'All routines') : editor === 'edit' ? 'Edit routine' : oneOff ? 'Schedule message' : 'New routine'}</h2>
    {#if id}<p class="chat-title" title={title}>{title}</p>{/if}
  </div>
    <button class="dialog-close" aria-label="Close routines" onclick={() => { dialog.close(); close(); }}><Icon name="close"/></button>
  </div>
  {#if error}<div class="error" role="alert">{error}
    {#if conflict && editor === 'edit'}<button disabled={busy} onclick={reload}>Reload routine</button>{/if}
  </div>{/if}
  {#if stale && editor === 'list'}<div class="error" role="alert">{stale}
    <button onclick={() => { stale = ''; fetches++; }}>Refresh</button>
  </div>{/if}
  {#if editor !== 'list'}
    <!-- A reloaded routine starts a new editor, which compares its input with the routine as it is now. -->
    {#key initial}
      <RoutineEditor {initial} once={oneOff} draft={oneOff ? draft : ''} {serviceChecks} {busy} bind:dirty {unauthorized} {save} cancel={cancelEdit}/>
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
              {@const labelId = 'routine-' + item.id}
              <li data-routine={item.id}>
                <div class="routine-title"><h3 id={labelId}>{item.name}</h3>
                  {#if item.state !== 'active'}<span class="state">{item.state === 'paused' ? 'Paused' : 'Finished'}</span>{/if}
                </div>
                <p class="schedule">{describeSchedule(item.schedule)}</p>
                {#if item.condition}
                  <p class="status">Watching {item.condition.name} · {item.condition.scope === 'user' ? 'User service' : 'System service'}</p>
                  {#if item.lastCheck}
                    <p class="status">Last check · {formatRoutineTime(item.lastCheck.checkedAt, item.schedule.timezone)} ·
                      {item.lastCheck.status === 'active' ? 'Active' : item.lastCheck.status === 'inactive' ? 'Inactive' : 'Status unavailable'}</p>
                  {/if}
                {/if}
                {#if item.nextRunAt !== null}
                  {@const due = item.nextRunAt <= Date.now()}
                  <p class="status">{item.condition ? (due ? 'Check due' : 'Next check') : (due ? 'Due' : 'Next run')} · {formatRoutineTime(item.nextRunAt, item.schedule.timezone)}{due ? ' · waiting to start' : ''}</p>
                {/if}
                <!-- A waiting run's workspace request shows in its chat, on the request's tool or a delegated task. -->
                {#if item.lastRun}
                  {@const run = item.lastRun}
                  <p class="status">Last run · {formatRoutineTime(run.scheduledAt, item.schedule.timezone)} ·
                    {#if run.status === 'waiting'}
                      <strong class="waiting">{describeRoutineRun(run)}</strong>
                      <button class="message-link" aria-describedby={labelId} onclick={() => openChat(group)}>Open chat</button>
                    {:else}
                      {describeRoutineRun(run)}
                      {#if id && run.messageId}
                        <button class="message-link" aria-describedby={labelId} onclick={() => viewMessage(run.messageId!)}>View in chat</button>
                      {/if}
                    {/if}
                  </p>
                {/if}
                {#if id}
                  <div class="actions">
                    {#if deleting === item.id}
                      <span id={labelId + '-confirm'}>Delete this routine?</span>
                      <button class="keep" disabled={busy} aria-describedby={labelId + '-confirm'} onclick={keep}>Cancel</button>
                      <button disabled={busy} aria-describedby={labelId + '-confirm'}
                        onclick={() => mutate(item.id, () => api(path + '/' + item.id, 'DELETE').then(() => undefined))}>Confirm delete</button>
                    {:else}
                      <button class="edit" disabled={busy} aria-describedby={labelId} onclick={() => edit(item)}>Edit</button>
                      {#if item.state !== 'finished'}
                        <button disabled={busy || (archived && item.state === 'paused')} aria-describedby={labelId}
                          onclick={() => mutate(item.id, () => api<Routine>(path + '/' + item.id, 'PATCH', { paused: item.state === 'active' }))}>
                          {item.state === 'active' ? 'Pause' : 'Resume'}
                        </button>
                      {/if}
                      <button class="delete" disabled={busy} aria-describedby={labelId} onclick={() => confirmDelete(item.id)}>Delete</button>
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
      {:else}<button class="primary" disabled={busy} onclick={() => edit()}><Icon name="plus"/> New routine</button>{/if}
    </div>{/if}
  {/if}
</dialog>

<style>
  .routines { width:min(34rem,calc(100% - 2rem)); padding:1.25rem; border:1px solid var(--control-border);
    background:var(--pipal-background); box-shadow:0 16px 60px #0003; }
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
  .message-link { padding:0 .25rem; border:0; background:transparent; text-decoration:underline; }
  .foot { margin-top:1rem; justify-content:flex-end; }
  .foot button { display:flex; align-items:center; gap:.4rem; }
  .error { margin:.6rem 0; }
  @media (max-width:760px) { .routines { width:100%; padding:1.25rem 1rem max(1rem,var(--dialog-bottom)); } }
</style>
