<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { ConversationSnapshot } from '@pipal/core/contracts';
  import { Transcript } from './transcript.svelte';
  import { watchConversation } from './watch-conversation';
  import Mark from './Mark.svelte';
  import { api, ApiError } from './api';
  import WorkspaceApproval from './WorkspaceApproval.svelte';
  import ToolActivity from './ToolActivity.svelte';
  import ChatEntry from './ChatEntry.svelte';
  import Markdown from './Markdown.svelte';
  import SearchActivity from './SearchActivity.svelte';

  let { id, name, live, result, failed, unauthorized }: {
    id: string; name: string; live: boolean; result: string; failed: boolean;
    unauthorized: (error: ApiError) => void;
  } = $props();
  const transcript = new Transcript();
  let snapshot = $derived(transcript.snapshot);
  let error = $state('');
  let paging = $state(false);
  let retry = $state(0);
  let mounted = true;
  onDestroy(() => { mounted = false; });

  function report(cause: unknown) {
    if (cause instanceof ApiError && cause.status === 401) unauthorized(cause);
    else error = cause instanceof Error ? cause.message : 'Could not load the transcript.';
  }
  $effect(() => {
    const path = 'conversations/' + id;
    const subscribe = live;
    void retry;
    let active = true;
    let stopWatching: (() => void) | undefined;
    error = '';
    async function load() {
      try {
        const first = await api<ConversationSnapshot>(path);
        if (!active) return;
        transcript.apply(first);
        if (!subscribe) return;
        stopWatching = watchConversation(id, next => {
          error = '';
          transcript.apply(next);
        }, () => { error = 'Reconnecting to the transcript…'; },
        () => { error = 'Reload to use this server version.'; });
      } catch (cause) { if (active) report(cause); }
    }
    void load();
    return () => { active = false; stopWatching?.(); };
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
  {:else if !snapshot}
    <p role="status">Loading transcript…</p>
  {/if}
  {#if transcript.before}
    <button type="button" onclick={loadEarlier} disabled={paging}>Load earlier messages</button>
  {/if}
  {#each transcript.entries as msg (msg.id)}
    <ChatEntry {msg} {transcript} assistantName={name} userName="Delegated task"/>
  {/each}
  {#if snapshot?.liveSearches?.length}<SearchActivity searches={snapshot.liveSearches} live/>{/if}
  {#each snapshot?.liveTools ?? [] as tool, index (transcript.liveToolKey(index))}
    {#if tool.approval}
      {#key tool.approval.taskId}
        <WorkspaceApproval {id} name={tool.name} approval={tool.approval} {unauthorized}/>
      {/key}
    {:else if !transcript.liveCall(tool)}
      <ToolActivity name={tool.name} status={tool.status} output={tool.output}/>
    {/if}
  {/each}
  {#if snapshot?.partial}
    <article><div class="speaker"><Mark size={20} />{name} · generating</div><Markdown text={snapshot.partial}/></article>
  {:else if live && snapshot?.status === 'running' && !snapshot.liveTools.length && !snapshot.liveSearches?.length}
    <p role="status">Waiting for {name}…</p>
  {/if}
  {#if failed && result}<div class="error">{result}</div>{/if}
</section>

<style>
  .delegate-transcript { --entry-gap:1rem; padding:.8rem; border-top:1px solid var(--line); }
  .delegate-transcript p { font-size:.78rem; color:var(--muted); }
</style>
