<script>
  import { flushSync, onMount, tick } from 'svelte';
  import Icon from '../../lib/Icon.svelte';
  import { request, read, remember } from './notes/api.js';

  const minWidth = 280, maxWidth = 720, defaultWidth = 380;
  let { context } = $props();
  let panel, opener, search = $state(), editor = $state(), Editor = $state.raw();
  let open = $state(false), narrow = $state(false), busy = $state(false);
  let width = $state(defaultWidth), preview = $state(false);
  let wrapCode = $state(read('wrapCode') !== '0');
  let draft = $state.raw(null);
  let rows = $state.raw([]), total = $state(0), query = $state(''), selected = $state(0);
  let loading = $state(false), error = $state.raw(null), message = $state(''), undo = $state('');
  let clip = $state.raw(null), clipBusy = $state(false);
  let listRequest, saveTimer, searchTimer, clipTimer, retryDelay = 1000, disposed = false;
  let returnFocus = null;

  const dates = new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric' });
  const transcript = () => document.querySelector('[data-pipal-region="transcript"]');
  const portal = element => {
    // Put Quote before the composer in tab order. Focusing the composer clears the selection.
    if (element.localName === 'dialog') document.body.append(element);
    else transcript()?.after(element);
    return () => element.remove();
  };

  function stopSearch() {
    clearTimeout(searchTimer);
    listRequest?.abort();
    loading = false;
  }

  async function refresh() {
    stopSearch();
    listRequest = new AbortController();
    const { signal } = listRequest;
    loading = true;
    error = null;
    try {
      const data = await request('?q=' + encodeURIComponent(query.trim()), { signal });
      if (signal.aborted) return;
      rows = data.notes;
      total = data.total;
      selected = 0;
    } catch (cause) {
      if (!signal.aborted) { error = { message:cause.message, retry:refresh }; rows = []; }
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  function changed() {
    clearTimeout(saveTimer);
    draft.error = '';
    retryDelay = 1000;
    saveTimer = setTimeout(save, 500);
  }

  async function save(keepalive = false) {
    const current = draft;
    if (!current) return;
    clearTimeout(saveTimer);
    const saved = await current.flush(keepalive);
    if (disposed || current !== draft) return;
    if (current.version) remember('last', current.id);
    if (!saved && current.error && !current.refused) {
      retryDelay = Math.min(30000, retryDelay * 2);
      saveTimer = setTimeout(save, retryDelay);
    }
  }

  async function settle(discard = false) {
    const current = draft;
    if (!current) return true;
    clearTimeout(saveTimer);
    if (discard || !current.body.trim()) {
      if (!await current.remove()) return false;
      if (current.version) {
        undo = current.id;
        message = 'Note deleted.';
      }
      draft = null;
      remember('last', '');
      return true;
    }
    if (!await current.flush()) return false;
    remember('last', current.id);
    return true;
  }

  function show() {
    if (open) return;
    returnFocus = document.activeElement;
    // Mount the controls before the native dialog picks a focus target.
    flushSync(() => { open = true; });
    remember('open', '1');
    displayPanel();
  }

  function displayPanel() {
    if (!open || !panel) return;
    if (panel.open) panel.close();
    if (narrow) panel.showModal(); else panel.show();
  }

  async function enter(view = 'resume', { id, record, focus = true } = {}) {
    if (busy) return;
    const wasOpen = open;
    busy = true;
    try {
      if (!await settle()) { show(); return; }
      show();
      error = null;
      if (view === 'resume' && draft) return;
      const wanted = view === 'resume' ? read('last') : id;
      if (view === 'new' || wanted || record) {
        stopSearch();
        try {
          // Start loading the editor and the note together. A capture already has the saved record.
          const [module, note] = await Promise.all([
            import('./notes/Editor.svelte'),
            wanted ? request('/' + encodeURIComponent(wanted)) : record
          ]);
          Editor = module.default;
          draft = new module.Draft(note);
          preview = !!note && read('preview') === '1';
          remember('last', note?.id ?? '');
          return;
        } catch (cause) {
          if (!cause.missing) {
            error = { message:cause.message, retry:() => enter(view, { id, record }) };
            return;
          }
          message = 'That note was deleted.';
        }
      }
      draft = null;
      remember('last', '');
      await refresh();
    } finally {
      busy = false;
      await tick();
      if (focus && open && (!narrow || wasOpen || view === 'new')) {
        if (draft) editor?.focus();
        else search?.focus({ preventScroll: true });
      } else if (open && narrow && draft && document.activeElement === document.body) {
        // Loading the note removed the focused search box. Keep focus in the modal.
        editor?.focus(view === 'note');
      }
    }
  }

  async function close() {
    if (busy) return false;
    busy = true;
    try {
      if (!await settle()) return false;
      stopSearch();
      draft = null; // Re-read the last saved version when the panel reopens.
      rows = [];
      total = 0;
      open = false;
      remember('open', '0');
      panel.close();
      const target = returnFocus?.isConnected && returnFocus !== document.body ? returnFocus : opener;
      target?.focus({ preventScroll:true });
      return true;
    } finally { busy = false; }
  }

  async function remove() {
    if (busy) return;
    busy = true;
    try {
      if (await settle(true)) await refresh();
    } finally { busy = false; }
    await tick();
    search?.focus();
  }

  async function restore() {
    if (busy || !undo) return;
    busy = true;
    try {
      await request('/' + undo + '/restore', { method:'POST', payload:{} });
      undo = '';
      message = 'Note restored.';
      if (!draft) await refresh();
    } catch (cause) { message = cause.message; }
    finally { busy = false; }
  }

  function togglePreview() {
    preview = !preview;
    remember('preview', preview ? '1' : '0');
    if (!preview) void tick().then(() => editor?.focus());
  }

  function toggleWrap() {
    wrapCode = !wrapCode;
    remember('wrapCode', wrapCode ? '1' : '0');
  }

  async function insert() {
    if (!context.canEditDraft || !draft) return;
    const body = draft.body;
    if (narrow) {
      if (!await close()) return;
      await tick();
    }
    context.setDraft(context.draft ? context.draft + '\n\n' + body : body);
    if (open) message = 'Inserted into message.';
  }

  async function copy() {
    try { await navigator.clipboard.writeText(draft.body); message = 'Copied.'; }
    catch { message = 'Clipboard unavailable.'; }
  }

  function resize(value) {
    width = Math.round(Math.max(minWidth, Math.min(maxWidth, Number(value) || defaultWidth)));
    document.documentElement.style.setProperty('--shade-notes-width', width + 'px');
  }

  function gripStart(event) {
    if (event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function gripMove(event) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(innerWidth - event.clientX);
  }
  function gripKeys(event) {
    if (event.key === 'ArrowLeft') resize(width + 16);
    else if (event.key === 'ArrowRight') resize(width - 16);
    else if (event.key === 'Home') resize(minWidth);
    else if (event.key === 'End') resize(maxWidth);
    else return;
    event.preventDefault();
    remember('width', String(width));
  }

  function filter(event) {
    query = event.currentTarget.value;
    stopSearch();
    loading = true;
    searchTimer = setTimeout(refresh, 140);
  }

  function listKeys(event) {
    if (event.isComposing || !rows.length || loading) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      selected = (selected + rows.length + (event.key === 'ArrowDown' ? 1 : -1)) % rows.length;
      panel.querySelector('#shade-row-' + rows[selected].id)?.scrollIntoView({ block:'nearest' });
    } else if (event.key === 'Enter') void enter('note', { id:rows[selected].id });
    else return;
    event.preventDefault();
  }

  function panelKeys(event) {
    if (narrow && event.key === 'Tab') event.stopPropagation(); // Native modal owns the tab sequence.
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (draft) void enter('list');
    else void close();
  }

  async function loadCapture() {
    try { return await import('./notes/capture.js'); }
    catch (cause) { console.warn('Could not load Shade selection tools.', cause); }
  }

  let tracking = false;
  function selectionChanged() {
    clip = null;
    const selection = document.getSelection();
    tracking = selection && !selection.isCollapsed
      && transcript()?.contains(selection.anchorNode);
    if (tracking) reposition();
    else clearTimeout(clipTimer);
  }

  function reposition() {
    if (!tracking || clipBusy) return;
    clearTimeout(clipTimer);
    clipTimer = setTimeout(async () => {
      const capture = await loadCapture();
      if (capture && tracking && !disposed && !clipBusy) clip = capture.captureSelection(context.conversationId, clip);
    }, 120);
  }

  function quoteSelection() {
    if (!clip || clipBusy || !context.canEditDraft || clip.conversationId !== context.conversationId) return;
    context.setDraft(clip.quote() + '\n\n' + context.draft);
    document.getSelection()?.removeAllRanges();
    clip = null;
  }

  async function clipSelection() {
    if (!clip || clipBusy || busy || clip.conversationId !== context.conversationId) return;
    clipBusy = true;
    const captured = clip;
    captured.id ??= crypto.randomUUID();
    try {
      const saved = await request('', { method:'POST', payload:{ id:captured.id, body:captured.body, source:captured.source } });
      if (disposed || clip !== captured || captured.conversationId !== context.conversationId) return;
      document.getSelection()?.removeAllRanges();
      clip = null;
      await enter('note', { record:saved });
    } catch (cause) {
      if (clip === captured) clip = { ...captured, error:cause.message };
    } finally {
      clipBusy = false;
      if (!disposed) reposition();
    }
  }

  async function revisit() {
    if (!open || busy) return;
    const current = draft;
    if (!current) return refresh();
    if (!current.version || current.dirty || current.conflict || current.deleted || current.saving) return;
    try {
      const record = await request('/' + current.id);
      if (draft === current && !current.dirty && !current.saving && record.version > current.version) current.accept(record);
    } catch (cause) {
      if (draft === current && cause.missing) current.failed(cause);
    }
  }

  $effect(() => {
    // An always-on beforeunload listener can keep the page out of the back/forward cache.
    if (!(draft?.dirty || draft?.saving)) return;
    const pending = event => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', pending);
    return () => window.removeEventListener('beforeunload', pending);
  });

  onMount(() => {
    const media = matchMedia('(max-width: 960px)');
    narrow = media.matches;
    resize(read('width'));
    const responsive = () => { narrow = media.matches; displayPanel(); };
    const flush = () => { if (draft?.dirty) void save(true); };
    const hidden = () => { if (document.hidden) flush(); };
    const events = new AbortController();
    const options = { signal:events.signal };
    window.addEventListener('shade:notes', () => enter(), options);
    window.addEventListener('shade:new-note', () => enter('new'), options);
    window.addEventListener('shade:note', e => enter('note', { id:e.detail }), options);
    window.addEventListener('focus', revisit, options);
    window.addEventListener('pagehide', flush, options);
    document.addEventListener('visibilitychange', hidden, options);
    document.addEventListener('selectionchange', selectionChanged, options);
    window.addEventListener('resize', reposition, options);
    document.addEventListener('scroll', reposition, { ...options, capture:true, passive:true });
    media.addEventListener('change', responsive, options);
    if (read('open') === '1') void enter('resume', { focus:false });
    return () => {
      disposed = true;
      if (draft?.dirty) void draft.flush(true);
      clearTimeout(saveTimer); clearTimeout(clipTimer); stopSearch();
      events.abort();
      document.documentElement.style.removeProperty('--shade-notes-width');
    };
  });
</script>

{#snippet notebook()}
  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 3v18m3-12h5m-5 4h4"/></svg>
{/snippet}

<button class="notes-opener" type="button" aria-label="Notes" title="Notes" aria-haspopup="dialog" bind:this={opener} aria-expanded={open} aria-controls="shade-notes" onclick={() => open ? close() : enter()}>
  {@render notebook()}
</button>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Escape navigates back from a note.) -->
<dialog {@attach portal} bind:this={panel} id="shade-notes" aria-label="Notes" onkeydown={panelKeys}
  oncancel={e => { e.preventDefault(); void close(); }}>
  {#if open}{@render contents()}{/if}
</dialog>

{#snippet contents()}
  <header>
    {#if draft}
      <button type="button" class="back" aria-label="Back to notes" disabled={busy} onclick={() => enter('list')}><Icon name="chevron"/>Notes</button>
      <span class="save-state" role="status">
        {#if draft.saving}Saving…
        {:else if draft.conflict || draft.deleted}Changed elsewhere
        {:else if draft.error || draft.dirty}Unsaved
        {:else if draft.version}<Icon name="check"/>Saved
        {:else}New note{/if}
      </span>
    {:else}
      <h2>Notes</h2><span class="count">{total || ''}</span>
    {/if}
    <button type="button" class="new" aria-label="New note" disabled={busy} onclick={() => enter('new')}><Icon name="plus"/>New</button>
    <button type="button" class="icon-button" aria-label="Close notes" title="Close notes" disabled={busy} onclick={close}><Icon name="close"/></button>
  </header>

  {#if error}
    <p class="notice" role="alert">{error.message} <button type="button" onclick={error.retry}>Retry</button></p>
  {/if}
  {#if draft}
    {#if draft.conflict || draft.deleted}
      <div class="notice" role="alert">
        <p>{draft.deleted ? 'This note was deleted in another window.' : 'This note has newer edits in another window.'}</p>
        <button type="button" onclick={() => { draft.keepMine(); void save(); }}>{draft.deleted ? 'Keep as new note' : 'Keep mine'}</button>
        <button type="button" onclick={() => {
          if (draft.conflict) draft.accept(draft.conflict);
          else { draft = null; void enter('list'); }
        }}>{draft.deleted ? 'Discard' : 'Load theirs'}</button>
      </div>
    {:else if draft.error}
      <div class="notice" role="alert">
        <p>{draft.error}</p>
        <button type="button" disabled={busy} onclick={() => save()}>Retry save</button>
        <button type="button" disabled={busy} onclick={() => {
          clearTimeout(saveTimer);
          draft = null;
          void enter('list');
        }}>Discard unsaved changes</button>
      </div>
    {/if}
    {#if draft.source && /^https?:\/\//i.test(draft.source.url)}
      <a class="source" href={draft.source.url} onclick={async e => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        const href = e.currentTarget.href;
        if (narrow ? await close() : await settle()) location.assign(href);
      }}>↩ From {draft.source.title || 'conversation'}</a>
    {/if}
    <div class="modes">
      <button class="mode" type="button" aria-pressed={!preview} onclick={() => { if (preview) togglePreview(); }}>Edit</button>
      <button class="mode" type="button" aria-pressed={preview} onclick={() => { if (!preview) togglePreview(); }}>Preview</button>
      <button class="icon-button wrap" type="button" aria-label="Wrap code lines" title="Wrap code lines" aria-pressed={wrapCode} onclick={toggleWrap}><Icon name="wrap"/></button>
      <button class="pin" type="button" aria-label={draft.pinned ? 'Unpin note' : 'Pin note'} aria-pressed={draft.pinned} disabled={busy} onclick={() => { draft.pinned = !draft.pinned; changed(); }}>
        {draft.pinned ? 'Pinned' : 'Pin'}
      </button>
    </div>
    <Editor bind:this={editor} {draft} {preview} {wrapCode} {changed} save={() => save()} {busy}/>
    <footer>
      <button type="button" disabled={!draft.body.trim()} onclick={copy}>Copy</button>
      <button type="button" class="insert" disabled={busy || !draft.body.trim() || !context.canEditDraft} onclick={insert}>Insert into message</button>
      <button type="button" class="delete" disabled={busy} onclick={remove}>Delete</button>
    </footer>
  {:else}
    <div class="search-box">
      <Icon name="search"/>
      <input class="search" type="search" role="combobox" aria-label="Search notes" aria-autocomplete="list"
        aria-controls="shade-list" aria-expanded="true" aria-activedescendant={rows[selected] ? 'shade-row-' + rows[selected].id : undefined}
        bind:this={search} placeholder="Search notes…" value={query} oninput={filter} onkeydown={listKeys}/>
    </div>
    <div class="rows" id="shade-list" role="listbox" aria-label="Saved notes" aria-busy={loading}>
      {#each rows as note, i (note.id)}
        <button type="button" id={'shade-row-' + note.id} role="option" aria-selected={i === selected}
          class="row" disabled={busy || loading} onfocus={() => selected = i} onclick={() => enter('note', { id:note.id })}>
          <strong>{#if note.pinned}<span class="dot" aria-label="Pinned">◆ </span>{/if}{note.title || 'Untitled'}</strong>
          <time datetime={new Date(note.updated_at).toISOString()}>{dates.format(note.updated_at)}</time>
          {#if note.snippet}<small>{note.snippet}</small>{/if}
        </button>
      {/each}
    </div>
    {#if !rows.length && !error}
      <div class="empty" role="status">
        {#if loading}Loading…
        {:else if query.trim()}No matching notes.
        {:else}
          {@render notebook()}
          <strong>No notes yet.</strong>
          <p>Select text in a chat to save it here, or start a note with <code>/new-note</code>.</p>
        {/if}
      </div>
    {/if}
  {/if}
  {#if message}
    <div class="toast" role="status">{message}
      {#if undo}<button type="button" disabled={busy} onclick={restore}>Undo delete</button>{/if}
      <button type="button" class="dismiss icon-button" aria-label="Dismiss message" onclick={() => { message = ''; undo = ''; }}><Icon name="close"/></button>
    </div>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div class="grip" role="separator" tabindex="0" aria-label="Resize notes" aria-orientation="vertical"
    aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width} onkeydown={gripKeys}
    onpointerdown={gripStart} onpointermove={gripMove} onpointerup={() => remember('width', String(width))}></div>
{/snippet}

{#if clip && !clip.hidden && clip.conversationId === context.conversationId}
  <div {@attach portal} class="save-clip" style:--x={clip.left + 'px'} style:top={clip.top + 'px'}>
    {#if context.canEditDraft}
      <button type="button" disabled={clipBusy} title="Quote in reply" onmousedown={e => e.preventDefault()} onclick={quoteSelection}>Quote</button>
    {/if}
    <button type="button" disabled={clipBusy} onmousedown={e => e.preventDefault()} onclick={clipSelection}>{clipBusy ? 'Saving…' : 'Save note'}</button>
    {#if clip.error}<span role="alert">{clip.error}</span>{/if}
  </div>
{/if}

<style>
  .notes-opener { display:grid; place-items:center; flex:none; width:var(--shade-control,30px); height:var(--shade-control,30px); padding:0; border:1px solid transparent; color:var(--muted); background:transparent; }
  .notes-opener[aria-expanded=true] { background:var(--shade-selected,var(--tint)); color:var(--shade-accent-ink,var(--pipal-accent)); }
  /* These pixel values mirror minWidth, maxWidth and defaultWidth. */
  dialog { --panel-width:clamp(280px,var(--shade-notes-width,380px),min(720px,42vw));
    --note-surface:color-mix(in srgb,var(--sidebar) 60%,var(--pipal-background));
    --note-toolbar:color-mix(in srgb,var(--pipal-foreground) 4%,var(--note-surface));
    --note-accent-ink:color-mix(in srgb,var(--pipal-accent) 65%,var(--pipal-foreground));
    --note-selected:var(--shade-selected,color-mix(in srgb,var(--pipal-foreground) 18%,var(--pipal-background)));
    position:fixed; inset:0 0 0 auto; width:var(--panel-width); height:100dvh; max-width:100%; max-height:none; margin:0;
    padding:0; border:0; border-left:1px solid var(--line); background:var(--note-surface); color:var(--pipal-foreground);
    overflow:visible; z-index:5; text-align:left; }
  :global(:root[data-scheme="light"]) dialog { --note-accent-ink:color-mix(in srgb,var(--pipal-accent) 25%,var(--pipal-foreground)); }
  dialog[open] { display:flex; flex-direction:column; }
  @media (min-width:961px) {
    :global(body:has(#shade-notes[open]) .shell) { margin-right:clamp(280px,var(--shade-notes-width,380px),min(720px,42vw)); }
  }
  header,.modes,footer,.toast { display:flex; align-items:center; flex:none; gap:.375rem; padding:.5rem .75rem; }
  /* Match Core's .work header; the body portal does not inherit --header-height. */
  header { height:48px; padding:0 .75rem 0 1rem; }
  header h2 { font-size:var(--shade-text,.875rem); line-height:1.4; font-weight:600; }
  dialog button { min-height:var(--shade-control,30px); padding:.25rem .55rem; font-size:var(--shade-ui,.8125rem); line-height:1.4; }
  header button,.modes button,footer button { background:transparent; border-color:transparent; color:var(--muted); white-space:nowrap; }
  header button,.icon-button { display:inline-flex; align-items:center; justify-content:center; gap:.35rem; }
  .icon-button { flex:none; width:var(--shade-control,30px); padding:0; background:transparent; border-color:transparent; }
  header .back { padding-inline:.1rem .35rem; font-size:var(--shade-text,.875rem); font-weight:600; color:var(--pipal-foreground); }
  .back :global(svg) { transform:rotate(180deg); }
  .row small,.empty { color:var(--muted); }
  .count,.save-state,time { color:var(--shade-subtle,var(--muted)); font-size:var(--shade-meta,.75rem); font-variant-numeric:tabular-nums; }
  .save-state :global(svg) { width:13px; height:13px; vertical-align:-.15em; margin-right:.3em; color:var(--syntax-green); }
  .save-state { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .new,.delete,.dismiss { margin-left:auto; }
  .modes { padding:0 .75rem; border-bottom:1px solid var(--line); }
  .modes .mode { margin-bottom:-1px; padding:.45rem .4rem; border-bottom:2px solid transparent; border-radius:0; }
  .mode + .mode { margin-inline-end:auto; }
  .modes [aria-pressed=true] { color:var(--note-accent-ink); font-weight:600; }
  .modes .mode[aria-pressed=true] { border-bottom-color:currentColor; }
  dialog:not(:has(:global(.preview pre))) .wrap { display:none; }
  .modes .wrap[aria-pressed=true] { background:var(--note-selected); color:var(--shade-accent-ink,var(--note-accent-ink)); }
  .pin[aria-pressed=true]::before { content:"◆ "; font-size:.72em; }
  .source { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; padding:.5rem 1rem; color:var(--note-accent-ink); font-size:var(--shade-meta,.75rem); text-underline-offset:.2em; }
  .search-box { display:flex; align-items:center; margin:.75rem 1rem; padding-inline:.65rem; gap:.5rem; border:1px solid var(--line);
    background:var(--note-toolbar); border-radius:var(--radius-sm); color:var(--muted); }
  .search-box:focus-within { border-color:var(--note-accent-ink); }
  .search { flex:1; min-width:0; min-height:var(--shade-control,30px); padding:.4rem 0; outline:0; border:0;
    background:transparent; font-size:var(--shade-ui,.8125rem); color:var(--pipal-foreground); }
  .search::placeholder { color:var(--muted); }
  .rows { overflow:auto; overscroll-behavior:contain; padding:0 .55rem .55rem; }
  .row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:baseline; gap:.25rem .5rem; width:100%; padding:.6rem .65rem;
    text-align:left; border-color:transparent; border-inline-start-width:2px; background:transparent; }
  .row:hover { background:var(--shade-hover,var(--tint)); }
  .row[aria-selected=true] { border-inline-start-color:var(--note-accent-ink); background:var(--note-selected); }
  .row:focus-visible { outline-offset:-2px; }
  .row strong,.row small { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .row strong { font-size:var(--shade-ui,.8125rem); font-weight:500; }
  .row[aria-selected=true] strong { font-weight:600; }
  .row[aria-selected=true] :is(small,time) { color:var(--pipal-foreground); }
  .row small { grid-column:1/-1; font-size:var(--shade-meta,.75rem); }
  .dot { margin-right:.4em; font-size:.65rem; color:var(--pipal-accent); }
  .empty,.notice { padding:.65rem .9rem; font-size:var(--shade-ui,.8125rem); line-height:1.6; }
  .empty { margin:clamp(1rem,12vh,6rem) auto 0; max-width:36ch; text-align:center; text-wrap:balance; }
  .empty svg { display:block; width:2rem; height:2rem; margin:0 auto .85rem; color:var(--note-accent-ink); }
  .empty strong { font-size:var(--shade-text); color:var(--pipal-foreground); }
  .empty p { margin-top:.5rem; font-size:var(--shade-meta); }
  .empty code { color:var(--note-accent-ink); }
  .notice { background:var(--note-toolbar); border-inline-start:3px solid var(--danger); border-bottom:1px solid var(--line); overflow-wrap:anywhere; }
  .notice p { margin-bottom:.35rem; }
  footer,.toast { flex-wrap:wrap; border-top:1px solid var(--line); }
  footer .insert { color:var(--note-accent-ink); font-weight:550; }
  footer .delete { color:var(--danger); }
  .toast { margin-top:auto; font-size:var(--shade-meta,.75rem); line-height:1.5; overflow-wrap:anywhere; }
  .grip { position:absolute; inset:0 auto 0 -4px; width:8px; touch-action:none; cursor:col-resize; }
  .grip:hover::after,.grip:focus-visible::after { content:""; position:absolute; inset:0 3px; background:var(--note-accent-ink); }
  .save-clip { display:grid; grid-template-columns:auto auto; position:fixed; z-index:8; left:0; translate:clamp(8px,var(--x) - 50%,100vw - 100% - 8px);
    background:var(--surface); border-radius:var(--radius-sm); color:var(--pipal-foreground); }
  .save-clip button { min-height:var(--shade-control,30px); font-size:var(--shade-ui,.8125rem); border-color:var(--control-border); }
  .save-clip button:has(+ button) { border-end-end-radius:0; border-start-end-radius:0; }
  .save-clip button + button { margin-inline-start:-1px; border-start-start-radius:0; border-end-start-radius:0; }
  .save-clip span { grid-column:1 / -1; max-width:13rem; font-size:var(--shade-meta,.75rem); }
  @media (pointer:coarse), (max-width:760px) {
    .notes-opener { width:44px; height:44px; }
    dialog button,.search,.save-clip button { min-height:44px; }
    .icon-button { width:44px; }
  }
  @media (max-width:960px) {
    dialog { width:min(100%,max(380px,var(--shade-notes-width,380px))); }
    dialog::backdrop { background:var(--overlay); }
    .grip { display:none; }
  }
  @media (max-width:760px) {
    dialog { width:100%; border-left:0; padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
    .search { font-size:1rem; }
  }
</style>
