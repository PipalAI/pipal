<script lang="ts">
  import { formatMessageText, type MessageAttachment } from '@pipal/core/contracts';
  import MessageActions from './MessageActions.svelte';
  import { apiPath } from './api';

  let { text, timestamp, messageId, attachments, speaker, pendingFiles, delivery }: {
    text: string; timestamp?: number; messageId?: string; attachments?: MessageAttachment[]; speaker: string;
    pendingFiles?: string[]; delivery?: string;
  } = $props();
</script>

<div class="bubble">
  <div class="speaker">{speaker}{#if delivery}<span role="status">· {delivery}</span>{/if}</div>
  {#if text}<div class="plain">{text}</div>{/if}
  {#each pendingFiles ?? [] as name}<div class="pending-file">{name}</div>{/each}
  {#if attachments?.length}
    <ul class="sent-files" aria-label="Message attachments">
      {#each attachments as file}
        <li>
          {#if 'text' in file}
            <details class="text-file">
              <summary>{file.name}</summary>
              <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable preview needs keyboard focus.) -->
              <pre tabindex="0">{file.text}</pre>
            </details>
          {:else}
            {const url = $derived(apiPath('uploads/' + encodeURIComponent(file.id)))}
            <a href={url} target="_blank" rel="noopener noreferrer" title={'Open ' + file.name}>
              {#if file.mimeType.startsWith('image/')}<img src={url} alt="" loading="lazy"/>{/if}
              <span>{file.name}</span>
            </a>
            {#if file.mode && file.mimeType === 'application/pdf'}<small>{file.mode}</small>{/if}
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>
{#if !delivery}<MessageActions text={formatMessageText(text, attachments)} {timestamp} {messageId} />{/if}

<style>
  .bubble { width:fit-content; max-width:100%; margin-inline-start:auto; padding:.75rem 1rem;
    background:var(--sidebar); border:1px solid var(--line); border-radius:var(--radius); }
  .text-file { max-width:100%; overflow-wrap:anywhere; }
  .text-file pre { max-height:45dvh; white-space:pre-wrap; overflow-wrap:anywhere; }
  .pending-file { font-size:.82rem; color:var(--muted); }
  .sent-files { display:flex; flex-wrap:wrap; gap:.65rem; margin:.35rem 0 0; padding:0; list-style:none; }
  .sent-files li, .sent-files a { display:flex; flex-direction:column; align-items:flex-start; max-width:100%; }
  .sent-files a { gap:.3rem; font-size:.82rem; overflow-wrap:anywhere; }
  .sent-files img { max-width:min(180px,100%); max-height:120px; border-radius:var(--radius-sm); }
  .sent-files small { color:var(--muted); font-size:.72rem; }
  .speaker { color:var(--muted); }
</style>
