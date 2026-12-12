<script lang="ts">
  import { getAbortSignal, onDestroy } from 'svelte';
  import type { ConversationSnapshot } from '@pipal/core/contracts';
  import { Transcript } from './transcript.svelte';
  import { watchConversation } from './watch-conversation';
  import { getUnauthorizedHandler, request } from './api';
  import TranscriptView from './TranscriptView.svelte';

  let { id, name, live, failure }: {
    id: string; name: string; live: boolean; failure?: string;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const transcript = new Transcript();
  let error = $state('');
  let paging = $state(false);
  let retry = $state(0);
  let mounted = true;
  onDestroy(() => { mounted = false; });

  function report(cause: unknown) {
    if (!handleUnauthorized(cause)) error = cause instanceof Error ? cause.message : 'Could not load the transcript.';
  }
  $effect(() => {
    const path = 'conversations/' + id;
    const subscribe = live;
    void retry;
    const signal = getAbortSignal();
    let stopWatching: (() => void) | undefined;
    error = '';
    async function load() {
      try {
        const first = await request<ConversationSnapshot>(path, { signal });
        if (signal.aborted) return;
        transcript.apply(first);
        if (!subscribe) return;
        stopWatching = watchConversation(id, next => {
          error = '';
          transcript.apply(next);
        }, () => { error = 'Reconnecting to the transcript…'; },
        () => { error = 'Reload to use this server version.'; });
      } catch (cause) { if (!signal.aborted) report(cause); }
    }
    void load();
    return () => stopWatching?.();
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
