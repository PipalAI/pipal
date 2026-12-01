<script lang="ts">
  import type { ChatMessage } from '@pipal/core/contracts';
  import type { Transcript } from './transcript.svelte';
  import ToolActivity from './ToolActivity.svelte';
  import Markdown from './Markdown.svelte';
  import Mark from './Mark.svelte';
  import MessageActions from './MessageActions.svelte';
  import SearchActivity from './SearchActivity.svelte';
  import SentMessage from './SentMessage.svelte';
  import WebArtifact from './WebArtifact.svelte';

  let { msg, transcript, anchor = false, assistantName = 'Pipal', userName = 'You' }: {
    msg: ChatMessage; transcript: Transcript; anchor?: boolean; assistantName?: string; userName?: string;
  } = $props();
</script>

{#if msg.artifact}
  <WebArtifact artifact={msg.artifact}/>
{:else if msg.role === 'tool'}
  <ToolActivity name={msg.name ?? 'Tool'} status={msg.failed ? 'failed' : 'result'} output={msg.text}/>
{:else}
  <article id={anchor ? 'message-' + msg.id : undefined} data-message-id={anchor ? msg.id : undefined} class:user={msg.role === 'user'}>
    {#if msg.role === 'user'}
      <SentMessage text={msg.text} timestamp={msg.timestamp} attachments={msg.attachments} textFiles={msg.textFiles}
        speaker={msg.routineName ? 'Routine · ' + msg.routineName : userName}/>
    {:else if msg.role === 'system'}
      <div class="speaker">System</div>
      <div class="plain">{msg.text}</div>
    {:else}
      <div class="speaker"><Mark size={20} />{assistantName}</div>
      {#if msg.searches?.length}<SearchActivity searches={msg.searches}/>{/if}
      {#if msg.text}<Markdown text={msg.text} />{/if}
      {@const sources = msg.sources?.filter(source => /^https?:\/\//i.test(source.url) && URL.canParse(source.url))}
      {#if sources?.length}
        <div class="sources">
          <strong>Sources</strong>
          <ul>{#each sources as source}
            <li><a href={source.url} target="_blank" rel="noopener noreferrer">{source.title || source.url}</a></li>
          {/each}</ul>
        </div>
      {/if}
      {#if msg.text.trim()}
        <MessageActions text={msg.text} timestamp={msg.timestamp} assistant/>
      {/if}
      {#each msg.calls ?? [] as call}
        {@const activity = transcript.activity(call)}
        <ToolActivity name={call.name} args={call.arguments} status={activity?.status ?? 'call'} output={activity?.output ?? ''}/>
      {/each}
    {/if}
  </article>
{/if}
