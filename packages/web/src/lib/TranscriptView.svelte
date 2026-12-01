<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Delegation } from '@pipal/core/contracts';
  import type { ApiError } from './api';
  import type { Transcript } from './transcript.svelte';
  import ChatEntry from './ChatEntry.svelte';
  import Markdown from './Markdown.svelte';
  import Mark from './Mark.svelte';
  import SearchActivity from './SearchActivity.svelte';
  import ToolActivity from './ToolActivity.svelte';
  import ToolGroup from './ToolGroup.svelte';
  import WorkspaceApproval from './WorkspaceApproval.svelte';

  let { transcript, unauthorized, assistantName = 'Pipal', userName = 'You', anchor = false,
    waitingFor = 'response', delegateActivity }: {
    transcript: Transcript; unauthorized: (error: ApiError) => void;
    assistantName?: string; userName?: string; anchor?: boolean; waitingFor?: string | null;
    delegateActivity?: Snippet<[Delegation, string, boolean, string]>;
  } = $props();

  let snapshot = $derived(transcript.snapshot);
</script>

{#each transcript.rows as row (row.key)}
  {#if row.kind === 'tools'}
    <ToolGroup calls={row.calls} {transcript}/>
  {:else if delegateActivity && row.message.role === 'tool' && row.message.delegation}
    {@render delegateActivity(row.message.delegation, row.message.failed ? 'failed' : 'completed', false, row.message.text)}
  {:else}
    <ChatEntry msg={row.message} {assistantName} {userName} {anchor}/>
  {/if}
{/each}
{#if snapshot}
  {#if delegateActivity && snapshot.worker}
    {@render delegateActivity(snapshot.worker, snapshot.worker.status, snapshot.worker.status === 'running', '')}
  {/if}
  {#if snapshot.liveSearches?.length}<SearchActivity searches={snapshot.liveSearches} live/>{/if}
  {#if snapshot.partial}
    <article><div class="speaker"><Mark size={20} />{assistantName} · generating</div><Markdown text={snapshot.partial}/></article>
  {:else if waitingFor && snapshot.status === 'running' && !snapshot.liveTools.length && !snapshot.liveSearches?.length}
    <div class="waiting-response" role="status"><Mark size={20} /> Waiting for {waitingFor}…</div>
  {/if}
  {#each snapshot.liveTools as tool, index (transcript.liveToolKey(index))}
    {#if delegateActivity && tool.delegation}
      {@render delegateActivity(tool.delegation, tool.status, true, '')}
    {:else if tool.approval}
      {#key tool.approval.taskId}
        <WorkspaceApproval id={snapshot.id} name={tool.name} approval={tool.approval} {unauthorized}/>
      {/key}
    {:else if !transcript.liveCall(tool)}
      <ToolActivity name={tool.name} status={tool.status} output={tool.output}/>
    {/if}
  {/each}
{/if}
