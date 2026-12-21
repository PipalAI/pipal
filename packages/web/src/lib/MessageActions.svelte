<script module lang="ts">
  import { readable } from 'svelte/store';

  const now = readable(0, set => {
    const update = () => set(Date.now());
    update();
    const interval = setInterval(update, 15_000);
    return () => clearInterval(interval);
  });
  const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' });

  function relativeTime(timestamp: number, current: number) {
    const minutes = Math.max(0, Math.floor((current - timestamp) / 60_000));
    if (minutes < 1) return 'now';
    if (minutes < 60) return minutes + 'm';
    if (minutes < 1440) return Math.floor(minutes / 60) + 'h';
    return Math.floor(minutes / 1440) + 'd';
  }
</script>

<script lang="ts">
  import type { WebSource } from '@pipal/core/contracts';
  import Icon from './Icon.svelte';

  let { text, timestamp, messageId, queuedId, sources, assistant = false }: {
    text: string;
    timestamp?: number;
    messageId?: string;
    queuedId?: string;
    sources?: WebSource[];
    assistant?: boolean;
  } = $props();
  let copyLabel = $derived(assistant ? 'Copy Markdown' : queuedId ? 'Copy queued message' : 'Copy message');
  const timeId = $props.id();
  let date = $derived(timestamp === undefined ? undefined : new Date(timestamp));
  let feedback = $state('');
  let linkFeedback = $state('');

  async function copy(value: string, success: string) {
    try {
      await navigator.clipboard.writeText(value);
      return success;
    } catch {
      return 'Copy unavailable';
    }
  }

  $effect(() => {
    if (feedback) {
      const resetTimer = setTimeout(() => feedback = '', 2200);
      return () => clearTimeout(resetTimer);
    }
  });
</script>

{#snippet timestampControl()}
  {#if date && Number.isFinite(date.getTime())}
    {const title = $derived(fullDate.format(date))}
    <button type="button" popovertarget={timeId} aria-label={(assistant ? 'Replied ' : 'Sent ') + title} {title}>
      <time datetime={date.toISOString()} {title}>{relativeTime(date.getTime(), $now)}</time>
    </button>
    <div class="full-time" id={timeId} popover="auto" ontoggle={() => linkFeedback = ''}>
      {title}
      {#if messageId}
        <button type="button" class="link" aria-live="polite"
          onclick={async () => linkFeedback = await copy(location.origin + location.pathname + '#message-' + messageId, 'Link copied')}>
          {linkFeedback || 'Copy message link'}
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

<div class={['actions', { assistant }]}>
  {#if !assistant}{@render timestampControl()}{/if}
  {#if text.trim()}<button type="button" onclick={async () => feedback = await copy(text, 'Copied')} title={copyLabel}
    aria-label={copyLabel} aria-describedby={queuedId} class={{ copied: feedback === 'Copied' }}>
    <Icon name={feedback === 'Copied' ? 'check' : 'copy'} />
  </button>{/if}
  {#if assistant}
    {@render timestampControl()}
  {/if}
  {#if sources?.length}
    <button type="button" class={{ copied: feedback === 'Links copied' }}
      onclick={async () => feedback = await copy(sources!.map(source => source.url).join('\n'), 'Links copied')}>
      {feedback === 'Links copied' ? feedback : 'Copy source links'}
    </button>
  {/if}
  <span role="status" class={{ 'visually-hidden': feedback !== 'Copy unavailable' }}>{feedback}</span>
</div>

<style>
  .actions { display:flex; justify-content:flex-end; align-items:center; gap:.125rem;
    color:var(--muted); font-size:.72rem; margin-top:.125rem; }
  .assistant { justify-content:flex-start; }
  .actions button { display:inline-flex; align-items:center; justify-content:center; min-height:28px; min-width:28px;
    padding:0 .25rem; border:0; background:transparent; }
  .actions button:hover, .actions button:focus-visible { color:var(--pipal-foreground); background:var(--tint); }
  .actions .copied { color:var(--pipal-accent); }
  .full-time .link { display:block; width:100%; margin-top:.25rem; color:var(--pipal-accent); text-decoration:underline; }
  .full-time { width:max-content; max-width:calc(100vw - 2rem); padding:.35rem .55rem; font-size:.74rem;
    border:1px solid var(--control-border); border-radius:var(--radius-sm); color:var(--pipal-foreground); background:var(--surface); }
  @supports (top:anchor(bottom)) {
    .full-time { inset:auto; bottom:calc(anchor(top) + .2rem); right:anchor(right); margin:0; position-try-fallbacks:flip-block; }
    .assistant .full-time { right:auto; left:anchor(left); }
  }
  @media (pointer:coarse), (max-width:760px) { .actions button { min-width:44px; min-height:44px; } }
</style>
