<script module lang="ts">
  let Markdown = $state.raw<typeof import('./Markdown.svelte').default | null>();
  let loading: Promise<void> | undefined;

  export function loadMarkdown() {
    return loading ??= import('./Markdown.svelte').then(
      module => { Markdown = module.default; },
      () => { Markdown = null; }
    );
  }

  // On failure the escaped text is the final layout. Message links can still land on it.
  export function markdownReady() {
    return Markdown !== undefined;
  }
</script>

<script lang="ts">
  import { isCitationUrl, type ChatMessage } from '@pipal/core/contracts';
  import ToolActivity from './ToolActivity.svelte';
  import Mark from './Mark.svelte';
  import MessageActions from './MessageActions.svelte';
  import SearchActivity from './SearchActivity.svelte';
  import SentMessage from './SentMessage.svelte';
  import WebArtifact from './WebArtifact.svelte';

  let { msg, anchor, assistantName, userName }: {
    msg: Omit<ChatMessage, 'id'> & { id?: string }; anchor: boolean; assistantName: string; userName: string;
  } = $props();
  let messageId = $derived(anchor ? msg.id : undefined);
</script>

{#if msg.artifact}
  <WebArtifact artifact={msg.artifact}/>
{:else if msg.role === 'tool'}
  <ToolActivity name={msg.name ?? 'Tool'} status={msg.failed ? 'failed' : 'result'} output={msg.text}/>
{:else}
  <article id={messageId && 'message-' + messageId} data-message-id={messageId} class={{ user: msg.role === 'user' }}>
    {#if msg.role === 'user'}
      <SentMessage {messageId} text={msg.text} timestamp={msg.timestamp} attachments={msg.attachments} textFiles={msg.textFiles}
        speaker={msg.routineName ? ['Routine', msg.routineName, msg.workspaceName].filter(Boolean).join(' · ') : userName}/>
    {:else if msg.workspaceChange}
      <div class="workspace-change">{msg.text}</div>
    {:else if msg.role === 'system'}
      <div class="speaker">System</div>
      <div class="plain">{msg.text}</div>
    {:else}
      <!-- Switching position on the same speaker suppresses scroll anchoring in Chromium. -->
      {#if msg.id === undefined}
        <div class="speaker"><Mark size={20} />{assistantName} · generating</div>
      {:else}
        <div class="speaker assistant-name"><Mark size={20} /><span class="name">{assistantName}</span></div>
      {/if}
      {#if msg.searches?.length}<SearchActivity searches={msg.searches}/>{/if}
      {#if msg.text && Markdown}
        <Markdown text={msg.text}/>
      {:else if msg.text}
        <div class="plain">{msg.text}</div>
      {/if}
      {const sources = $derived(msg.sources?.filter(source => isCitationUrl(source.url)))}
      {#if sources?.length}
        <div class="sources">
          <strong>Sources</strong>
          <ul>{#each sources as source}
            <li><a href={source.url} target="_blank" rel="noopener noreferrer">{source.title || source.url}</a></li>
          {/each}</ul>
        </div>
      {/if}
      {#if msg.id !== undefined && (msg.text || sources?.length)}
        <MessageActions {messageId} text={msg.text} timestamp={msg.timestamp} {sources} assistant/>
      {/if}
    {/if}
  </article>
{/if}

<style>
  .workspace-change { display:flex; align-items:center; gap:.75rem; text-align:center; font-size:.78rem; color:var(--muted); }
  .workspace-change::before, .workspace-change::after { content:''; flex:1 0 1rem; height:1px; background:var(--line); }
</style>
