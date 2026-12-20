<script lang="ts">
  import { formatMessageText, type AttachmentInfo, type TextFile } from '@pipal/core/contracts';
  import MessageActions from './MessageActions.svelte';
  import { apiPath } from './api';

  let { text, timestamp, messageId, attachments, textFiles, speaker, pendingFiles, delivery }: {
    text: string; timestamp?: number; messageId?: string; attachments?: AttachmentInfo[]; textFiles?: TextFile[]; speaker: string;
    pendingFiles?: string[]; delivery?: string;
  } = $props();

  // Older clients sent the prompt and file contents as one string. Fold only
  // long messages with that layout, keeping every character available to copy.
  let legacyHeader = $derived(!textFiles?.length && (text.length > 1000 || text.split('\n', 9).length > 8)
    ? /(?:^|\n\n)File: [^\n]+\n/u.exec(text) : null);
  let prompt = $derived(legacyHeader ? text.slice(0, legacyHeader.index) : text);
</script>

{#snippet filePreview(label: string, contents: string)}
  <details class="text-file">
    <summary>{label}</summary>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable preview needs keyboard focus.) -->
    <pre tabindex="0">{contents}</pre>
  </details>
{/snippet}

<div class="bubble">
  <div class="speaker">{speaker}{#if delivery}<span role="status">· {delivery}</span>{/if}</div>
  {#if prompt}<div class="plain">{prompt}</div>{/if}
  {#each pendingFiles ?? [] as name}<div class="pending-file">{name}</div>{/each}
  {#each textFiles ?? [] as file}
    {@render filePreview(file.name, file.text)}
  {/each}
  {#if legacyHeader}
    {@render filePreview('Show full message', text.slice(legacyHeader.index).trimStart())}
  {/if}
  {#if attachments?.length}
    <ul class="sent-files" aria-label="Message attachments">
      {#each attachments as file}
        {const url = $derived(apiPath('uploads/' + encodeURIComponent(file.id)))}
        <li><a href={url} target="_blank" rel="noopener noreferrer" title={'Open ' + file.name}>
          {#if file.mimeType.startsWith('image/')}<img src={url} alt="" loading="lazy"/>{/if}
          <span>{file.name}</span>
        </a>{#if file.mode && file.mimeType === 'application/pdf'}<small>{file.mode}</small>{/if}</li>
      {/each}
    </ul>
  {/if}
</div>
{#if !delivery}<MessageActions text={formatMessageText(text, textFiles)} {timestamp} {messageId} />{/if}

<style>
  .bubble { width:fit-content; max-width:100%; margin-inline-start:auto; padding:.75rem 1rem;
    background:var(--sidebar); border:1px solid var(--line); border-radius:var(--radius); }
  .text-file pre { max-height:45dvh; white-space:pre-wrap; overflow-wrap:anywhere; }
  .pending-file { font-size:.82rem; color:var(--muted); }
  .sent-files { display:flex; flex-wrap:wrap; gap:.65rem; margin:.35rem 0 0; padding:0; list-style:none; }
  .sent-files li, .sent-files a { display:flex; flex-direction:column; align-items:flex-start; max-width:100%; }
  .sent-files a { gap:.3rem; font-size:.82rem; overflow-wrap:anywhere; }
  .sent-files img { max-width:min(180px,100%); max-height:120px; border-radius:var(--radius-sm); }
  .sent-files small { color:var(--muted); font-size:.72rem; }
  .speaker { color:var(--muted); }
</style>
