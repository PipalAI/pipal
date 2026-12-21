<script lang="ts">
  import { getAbortSignal, onDestroy } from 'svelte';
  import type { ConversationSnapshot } from '@pipal/core/contracts';
  import { Transcript } from './transcript.svelte';
  import { setConversationResync, watchConversation } from './watch-conversation';
  import { getUnauthorizedHandler, request } from './api';
  import TranscriptView from './TranscriptView.svelte';

  let { id, name, live, failure }: {
    id: string; name: string; live: boolean; failure?: string;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const transcript = new Transcript();
  let watch: ReturnType<typeof watchConversation> | undefined;
  setConversationResync(() => watch?.resync());
  let error = $state('');
  let paging = $state(false);
  let retry = $state(0);
  let reconnecting = $state(false);
  let mounted = true;
  onDestroy(() => { mounted = false; });

  function report(cause: unknown) {
    if (!handleUnauthorized(cause)) error = cause instanceof Error ? cause.message : 'Could not load the transcript.';
  }
  $effect(() => {
    void retry;
    error = '';
    reconnecting = false;
    if (!live) return;
    watch = watchConversation(id, next => {
      reconnecting = false;
      error = '';
      transcript.apply(next);
    }, () => { reconnecting = true; error = 'Reconnecting to the transcript…'; },
    () => { reconnecting = false; error = 'Reload to use this server version.'; });
    return watch;
  });

  // The stream starts with a full snapshot. On a sustained failure, a GET also
  // exposes HTTP errors (including 401) that EventSource hides.
  $effect(() => {
    if (live && !reconnecting) return;
    void retry;
    const signal = getAbortSignal();
    request<ConversationSnapshot>('conversations/' + id, { signal }).then(next => {
      if (!signal.aborted) transcript.apply(next);
    }).catch(cause => { if (!signal.aborted) report(cause); });
  });

  async function loadEarlier() {
    const before = transcript.before;
    if (!before || paging) return;
    paging = true;
    try {
      const page = await transcript.fetchEarlier(id, before);
      if (mounted) transcript.prepend(page, before);
    } catch (cause) { if (mounted) report(cause); }
    finally { paging = false; }
  }
</script>

<section class="delegate-transcript transcript-flow" aria-label={name + ' transcript'}>
  {#if error}
    <p role="alert">{error} <button type="button" onclick={() => retry++}>Retry</button></p>
  {:else if !transcript.snapshot}
    <p role="status">Loading transcript…</p>
  {/if}
  {#if transcript.before}
    <button type="button" onclick={loadEarlier} disabled={paging}>Load earlier messages</button>
  {/if}
  <TranscriptView {transcript} assistantName={name} userName="Delegated task" waitingFor={live ? name : null} connected={live && !error}/>
  {#if failure}<div class="error">{failure}</div>{/if}
</section>

<style>
  .delegate-transcript { --entry-gap:1rem; padding:.8rem; border-top:1px solid var(--line); }
  .delegate-transcript p { font-size:.78rem; color:var(--muted); }
</style>
