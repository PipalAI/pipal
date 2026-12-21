<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Delegation } from '@pipal/core/contracts';
  import type { Transcript } from './transcript.svelte';
  import { describeCompaction, describeRetry } from './status-text';
  import ChatEntry from './ChatEntry.svelte';
  import Mark from './Mark.svelte';
  import SearchActivity from './SearchActivity.svelte';
  import ToolActivity from './ToolActivity.svelte';
  import ToolGroup from './ToolGroup.svelte';
  import WorkspaceApproval from './WorkspaceApproval.svelte';

  let { transcript, assistantName = 'Pipal', userName = 'You', anchor = false,
    waitingFor = 'response', connected, delegateActivity, gap }: {
    transcript: Transcript; gap?: Snippet;
    assistantName?: string; userName?: string; anchor?: boolean; waitingFor?: string | null; connected: boolean;
    delegateActivity?: Snippet<[Delegation, boolean, string?]>;
  } = $props();

  let snapshot = $derived(transcript.snapshot);
  let delegations = $derived(snapshot?.delegations);
  const live = { role: 'live', id: Symbol() } as const;
  let hasActivity = $derived(!!(delegations?.length || snapshot?.liveSearches?.length));
  // Keep the row stable across chunks. Only its text depends on the current snapshot.
  const draft = { role: 'assistant' as const, id: undefined, get text() { return snapshot!.partial; } };
  let rows = $derived.by(() => {
    const saved = transcript.rows;
    if (!hasActivity) return transcript.partialKey ? [...saved, draft] : saved;
    return transcript.partialKey ? [...saved, live, draft] : [...saved, live];
  });
  let delegateIds = $derived(delegations && new Set(delegations.map(child => child.conversationId)));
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

{#each rows as row (row.role === 'assistant' ? transcript.assistantKey(row) : row.id)}
  {#if row.role === 'live'}
    {#if delegateActivity}
      {#each delegations ?? [] as child (child.conversationId)}
        {@render delegateActivity(child, child.status === 'running' || child.status === 'waiting' || child.status === 'stopping')}
      {/each}
    {/if}
    {#if snapshot?.liveSearches?.length}<SearchActivity searches={snapshot.liveSearches} live/>{/if}
  {:else if row.role === 'gap'}
    {@render gap?.()}
  {:else if row.role === 'assistant' && row.id && row.id === snapshot?.pendingQuestionId}
    <div id={'message-' + row.id} data-message-id={row.id} class="waiting-response" role="status">
      <Mark size={20} />{assistantName} has {('questions' in row && row.questions && row.questions.length > 1) ? row.questions.length + ' questions' : 'a question'} for you
    </div>
  {:else if row.role === 'tools'}
    <ToolGroup calls={row.calls} {transcript}/>
  {:else if delegateActivity && row.role === 'tool' && row.delegation}
    {#if !delegateIds?.has(row.delegation.conversationId)}
      {@render delegateActivity(row.delegation, false, row.text)}
    {/if}
  {:else}
    <ChatEntry msg={row} {assistantName} {userName} {anchor}/>
  {/if}
{/each}
{#if snapshot}
  {#if !snapshot.partial && waitingFor && snapshot.status === 'running' && !snapshot.retry && !waitingOnCompaction && !snapshot.liveTools.length && !snapshot.liveSearches?.length}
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
    {#if tool.approval}
      {#key tool.approval.taskId}
        <WorkspaceApproval id={snapshot.id} name={tool.name} approval={tool.approval}/>
      {/key}
    {:else if !transcript.liveCall(tool)}
      <ToolActivity name={tool.name} status={tool.status} output={tool.output}/>
    {/if}
  {/each}
{/if}
