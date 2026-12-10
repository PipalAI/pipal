<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Delegation } from '@pipal/core/contracts';
  import type { ApiError } from './api';
  import type { Transcript } from './transcript.svelte';
  import { describeCompaction, describeRetry } from './status-text';
  import ChatEntry from './ChatEntry.svelte';
  import Markdown from './Markdown.svelte';
  import Mark from './Mark.svelte';
  import SearchActivity from './SearchActivity.svelte';
  import ToolActivity from './ToolActivity.svelte';
  import ToolGroup from './ToolGroup.svelte';
  import WorkspaceApproval from './WorkspaceApproval.svelte';

  let { transcript, unauthorized, assistantName = 'Pipal', userName = 'You', anchor = false,
    waitingFor = 'response', connected, delegateActivity }: {
    transcript: Transcript; unauthorized: (error: ApiError) => void;
    assistantName?: string; userName?: string; anchor?: boolean; waitingFor?: string | null; connected: boolean;
    delegateActivity?: Snippet<[Delegation, string, boolean, string]>;
  } = $props();

  let snapshot = $derived(transcript.snapshot);
  let waitingOnCompaction = $derived(snapshot?.compactions?.some(task => task.blocking));
  let scheduled = $derived(!!(snapshot?.retry || snapshot?.compactions?.some(task => task.retry)));
  let now = $state(Date.now());

  // The host sends the backoff once. Count it down locally until the next snapshot.
  $effect(() => {
    if (!connected || !scheduled) return;
    now = Date.now();
    const timer = window.setInterval(() => { now = Date.now(); }, 1000);
    return () => window.clearInterval(timer);
  });
</script>

{#each transcript.rows as row (row.key)}
  {#if row.kind === 'tools'}
    <ToolGroup calls={row.calls} {transcript}/>
  {:else if delegateActivity && row.message.role === 'tool' && row.message.delegation}
    {#if !snapshot?.delegations?.some(child => child.conversationId === row.message.delegation?.conversationId)}
      {@render delegateActivity(row.message.delegation, row.message.delegation.status, false, row.message.text)}
    {/if}
  {:else}
    <ChatEntry msg={row.message} {assistantName} {userName} {anchor}/>
  {/if}
{/each}
{#if snapshot}
  {#if delegateActivity}
    {#each snapshot.delegations ?? [] as child (child.conversationId)}
      {@render delegateActivity(child, child.status, child.status === 'running' || child.status === 'waiting', '')}
    {/each}
  {/if}
  {#if snapshot.liveSearches?.length}<SearchActivity searches={snapshot.liveSearches} live/>{/if}
  {#if snapshot.partial}
    <article><div class="speaker"><Mark size={20} />{assistantName} · generating</div><Markdown text={snapshot.partial}/></article>
  {:else if waitingFor && snapshot.status === 'running' && !snapshot.retry && !waitingOnCompaction && !snapshot.liveTools.length && !snapshot.liveSearches?.length}
    <div class="waiting-response" role="status"><Mark size={20} /> Waiting for {waitingFor}…</div>
  {/if}
  {#if connected}
    {#if snapshot.retry}
      <div class="waiting-response" role="status"><Mark size={20} /> {describeRetry(snapshot.retry, snapshot.retry.attempt, 'Retrying the model request', now)}</div>
    {/if}
    {#each snapshot.compactions ?? [] as task}
      <div class="waiting-response" role="status"><Mark size={20} /> {describeCompaction(task, now)}</div>
    {/each}
  {/if}
  {#each snapshot.liveTools as tool, index (transcript.liveToolKey(index))}
    {#if delegateActivity && tool.delegation}
      {#if !snapshot.delegations?.some(child => child.conversationId === tool.delegation?.conversationId)}
        {@render delegateActivity(tool.delegation, tool.delegation.status, true, '')}
      {/if}
    {:else if tool.approval}
      {#key tool.approval.taskId}
        <WorkspaceApproval id={snapshot.id} name={tool.name} approval={tool.approval} {unauthorized}/>
      {/key}
    {:else if !transcript.liveCall(tool)}
      <ToolActivity name={tool.name} status={tool.status} output={tool.output}/>
    {/if}
  {/each}
{/if}
