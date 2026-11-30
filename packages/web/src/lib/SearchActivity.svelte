<script module lang="ts">
  const actions: Record<string, { label: string; icon: 'search' | 'page' | 'find' }> = {
    search: { label: 'Search', icon: 'search' },
    open_page: { label: 'Open page', icon: 'page' },
    find: { label: 'Find on page', icon: 'find' },
    find_in_page: { label: 'Find on page', icon: 'find' }
  };
</script>

<script lang="ts">
  import type { WebSearchActivity } from '@pipal/core/contracts';
  import Icon from './Icon.svelte';

  let { searches, live = false }: { searches: WebSearchActivity[]; live?: boolean } = $props();

  function previewText(input: string | undefined, search: WebSearchActivity) {
    const url = search.url && URL.parse(search.url);
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return input;
    if (input === search.url) return url.host + url.pathname;
    if (input === search.pattern) return '“' + search.pattern + '” · ' + url.host;
    return input;
  }

  let open = $derived(live);
  let failed = $derived(searches.filter(search => search.status === 'failed').length);
  let interrupted = $derived(searches.filter(search => search.status === 'interrupted').length);
  let running = $derived(searches.some(search => search.status === 'running'));
</script>

<details bind:open class="search-activity">
  <summary class="group-heading">
    <span class="caret"><Icon name="chevron" /></span>
    <strong>Web search</strong>
    <span class="count">· {searches.length} {searches.length === 1 ? 'call' : 'calls'}</span>
    <span class="group-status">
      {#if failed}<span class="failed">{failed} failed</span>{/if}
      {#if interrupted}<span class="failed">{interrupted} interrupted</span>{/if}
      {#if running}<span>Running</span>{/if}
      {#if searches.length && !failed && !interrupted && !running}
        <span class="success" role="img" aria-label="Completed" title="Completed"><Icon name="check" /></span>
      {/if}
    </span>
  </summary>
  <ol>
    {#each searches as search (search.id)}
      {@const action = actions[search.action ?? 'search'] ?? { label: 'Web search', icon: 'search' as const }}
      {@const queries = [...new Set([search.query, ...(search.queries ?? [])].filter(Boolean))]}
      {@const inputs = [...queries, search.pattern, search.url].filter(Boolean)}
      <li>
        <span class="node"><Icon name={action.icon} /></span>
        {#if inputs.length}
          <details class="call">
            <summary class="call-heading">
              <strong>{action.label}</strong>
              <span class="preview">{previewText(inputs[0], search)}</span>
              {#if queries.length > 1}<span class="extra">+{queries.length - 1} {queries.length === 2 ? 'query' : 'queries'}</span>{/if}
              <span class="caret"><Icon name="chevron" /></span>
            </summary>
            <div class="inputs">
              {#each inputs as input}<div>{input}</div>{/each}
            </div>
          </details>
        {:else}
          <strong class="empty">{action.label}</strong>
        {/if}
        {#if search.status !== 'completed'}
          <span class="status" class:failed={search.status !== 'running'}>{search.status}</span>
        {/if}
      </li>
    {/each}
  </ol>
</details>

<style>
  .search-activity { margin:0 0 .75rem; }
  .group-heading, .call-heading { display:flex; align-items:center; gap:.4rem; list-style:none; }
  summary::-webkit-details-marker { display:none; }
  summary:focus-visible { outline-offset:-2px; }
  .caret, .node, .success { display:inline-flex; align-items:center; }
  .caret { flex:none; color:var(--muted); }
  .caret :global(svg) { width:12px; height:12px; }
  details[open] > summary > .caret { transform:rotate(90deg); }
  strong { font-weight:550; }
  .count, .group-status, .preview, .extra, .status { color:var(--muted); }
  .group-status { display:flex; flex-wrap:wrap; justify-content:end; gap:.4rem; margin-inline-start:auto; font-size:.72rem; }
  .success { color:var(--pipal-accent); }
  ol { margin:0; padding:.35rem .7rem; list-style:none; border-top:1px solid var(--line); }
  li { position:relative; display:grid; grid-template-columns:1rem minmax(0,1fr) auto; align-items:start; column-gap:.45rem; }
  li:not(:last-child)::before { content:''; position:absolute; inset-inline-start:.5rem; top:1.3rem; bottom:-.4rem; border-inline-start:1px solid var(--line); }
  .node { position:relative; margin-top:.45rem; background:var(--surface); color:var(--muted); }
  .call { margin:0; border:0; background:transparent; }
  .call > .call-heading { min-height:1.9rem; padding:.2rem .15rem; }
  .call-heading strong, .extra { flex:none; }
  .preview { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .call-heading .caret { margin-inline-start:auto; }
  .call[open] .preview, .call[open] .extra { display:none; }
  .inputs { padding:0 .15rem .45rem; line-height:1.5; overflow-wrap:anywhere; }
  .inputs div + div { margin-top:.25rem; }
  .empty, .status { padding-top:.35rem; }
  .extra, .status { font-size:.72rem; }
  .failed { color:var(--danger); }
</style>
