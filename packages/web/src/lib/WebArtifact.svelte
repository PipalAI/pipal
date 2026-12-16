<script lang="ts">
  import type { WebArtifactRef } from '@pipal/core/contracts';
  import { apiPath } from './api';

  let { artifact }: { artifact: WebArtifactRef } = $props();
  const noticeId = $props.id();
  let open = $state(false);
  const path = $derived(apiPath(`conversations/${artifact.conversationId}/artifacts/${artifact.id}`));
</script>

<section class="artifact" aria-label={artifact.title}>
  <div class="controls">
    <strong>{artifact.title}</strong>
    {#if artifact.kind === 'file'}
      <a href={path + '/download'} download>{artifact.revises ? 'Download updated file' : 'Download file'}</a>
    {:else}
      <button type="button" aria-expanded={open} aria-describedby={noticeId} onclick={() => open = !open}>{open ? 'Close preview' : 'Open preview'}</button>
      <a href={path + '/download'} aria-describedby={noticeId} download>Download HTML</a>
    {/if}
  </div>
  {#if artifact.kind !== 'file'}
    <p id={noticeId}>This preview can send data over WebRTC. Don’t enter sensitive information. Downloaded HTML runs outside Pipal’s sandbox.</p>
    {#if open}
      <iframe title={artifact.title + ' preview'} src={path + '/preview'} sandbox="allow-scripts allow-forms allow-modals" referrerpolicy="no-referrer"></iframe>
    {/if}
  {/if}
</section>

<style>
  .artifact { min-width:0; border:1px solid var(--line); border-radius:var(--radius); background:var(--surface); }
  .controls { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem .75rem; padding:.65rem .75rem; }
  strong { flex:1 1 12rem; min-width:0; overflow-wrap:anywhere; font-size:.9rem; }
  button, a { font-size:.8rem; }
  p { margin:0; padding:0 .75rem .65rem; font-size:.8rem; line-height:1.5; color:var(--muted); }
  iframe { display:block; width:100%; height:clamp(240px, 55dvh, 420px); border:0; border-top:1px solid var(--line); background:white; color-scheme:light; }
</style>
