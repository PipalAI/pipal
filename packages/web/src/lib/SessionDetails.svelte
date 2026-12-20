<script lang="ts">
  import { onMount } from 'svelte';
  import type { ConversationSnapshot, SessionInfo } from '@pipal/core/contracts';
  import { getUnauthorizedHandler, request } from './api';
  import ContextUsage from './ContextUsage.svelte';
  import Icon from './Icon.svelte';

  let { id, window: usage, model, close }: {
    id: string;
    window?: ConversationSnapshot['contextWindow'];
    model: string;
    close: () => void;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const controller = new AbortController();
  let dialog: HTMLDialogElement;
  let info = $state<SessionInfo>();
  let error = $state('');
  let loading = $state(false);
  const count = new Intl.NumberFormat();
  const percent = new Intl.NumberFormat(undefined, { style:'percent', maximumFractionDigits:1 });
  const dollars = new Intl.NumberFormat(undefined, { style:'currency', currency:'USD', minimumFractionDigits:3 });
  const seconds = new Intl.NumberFormat(undefined, { style:'unit', unit:'second', unitDisplay:'narrow', maximumFractionDigits:1 });
  let other = $derived(info ? info.messages.total - info.messages.user - info.messages.assistant - info.messages.toolResults : 0);
  function duration(ms: number | null) { return ms === null ? 'Unavailable' : seconds.format(ms / 1000); }

  async function refresh() {
    if (!id || loading) return;
    error = '';
    loading = true;
    try {
      const result = await request<SessionInfo>('conversations/' + id + '/session-info', { signal: controller.signal });
      if (dialog?.isConnected) info = result;
    } catch (e) {
      if (dialog?.isConnected && !handleUnauthorized(e)) error = e instanceof Error ? e.message : 'Could not load session info.';
    } finally { loading = false; }
  }
  onMount(() => {
    dialog.showModal();
    void refresh();
    return () => controller.abort();
  });
</script>

<dialog class="workspace-dialog session" closedby="any" bind:this={dialog} aria-labelledby="session-title" onclose={close}>
  <div class="title-row">
    <h2 id="session-title">Session info</h2>
    {#if id}<button class="refresh" disabled={loading} onclick={refresh}>{loading ? 'Refreshing…' : 'Refresh statistics'}</button>{/if}
    <button class="dialog-close" aria-label="Close session info" onclick={() => dialog.close()}><Icon name="close"/></button>
  </div>
  {#if error}<p role="alert" class="error">{error}</p>{/if}
  {#if !id}
    <p>Send a message to start a session.</p>
  {:else if info}
    <dl class="metrics">
      <div><dt>Recorded time</dt><dd>{duration(info.timing.modelMs === null || info.timing.toolMs === null ? null : info.timing.modelMs + info.timing.toolMs)}</dd></div>
      <div><dt>Model time</dt><dd>{duration(info.timing.modelMs)}</dd></div>
      <div><dt>Tool time</dt><dd>{duration(info.timing.toolMs)}</dd></div>
      <div><dt>Estimated total cost</dt><dd>{dollars.format(info.cost + (info.specialists?.cost ?? 0))}</dd></div>
    </dl>
    <p>Costs use reported charges or API prices. Totals exclude automatic chat titles.</p>
    <div class="groups">
      {#if usage}
        <section>
          <h3>Current context</h3>
          <ContextUsage window={usage} {model}/>
        </section>
      {/if}
      <section>
        <h3>{info.specialists ? 'Tokens in this chat' : 'Cumulative tokens'}</h3>
        <dl class="rows">
          <dt>Input</dt><dd>{count.format(info.tokens.input)}</dd>
          <dt>Cached</dt><dd>{count.format(info.tokens.cached)}{#if info.tokens.input} ({percent.format(info.tokens.cached / info.tokens.input)}){/if}</dd>
          <dt>Uncached</dt><dd>{count.format(info.tokens.uncached)}</dd>
          <dt>Output</dt><dd>{count.format(info.tokens.output)}</dd>
          <dt>Total tokens</dt><dd>{count.format(info.tokens.total)}</dd>
        </dl>
      </section>
      {#if info.specialists}
        <section>
          <h3>Chat and delegated task usage</h3>
          <table aria-label="Chat and delegated task usage">
            <thead><tr><th>Conversation</th><th>Tokens</th><th>Est. cost</th></tr></thead>
            <tbody>
              <tr><th scope="row">This chat</th><td>{count.format(info.tokens.total)}</td><td>{dollars.format(info.cost)}</td></tr>
              <tr><th scope="row">Delegated tasks ({info.specialists.count})</th><td>{count.format(info.specialists.tokens)}</td><td>{dollars.format(info.specialists.cost)}</td></tr>
              <tr><th scope="row">Total</th><td>{count.format(info.tokens.total + info.specialists.tokens)}</td><td>{dollars.format(info.cost + info.specialists.cost)}</td></tr>
            </tbody>
          </table>
        </section>
      {/if}
      <section>
        <h3>Messages</h3>
        <dl class="rows">
          <dt>Total</dt><dd>{count.format(info.messages.total)}</dd>
          <dt>User</dt><dd>{count.format(info.messages.user)}</dd>
          <dt>Assistant</dt><dd>{count.format(info.messages.assistant)}</dd>
          <dt>Tool calls</dt><dd>{count.format(info.messages.toolCalls)}</dd>
          <dt>Tool results</dt><dd>{count.format(info.messages.toolResults)}</dd>
          {#if other > 0}<dt>System / other</dt><dd>{count.format(other)}</dd>{/if}
        </dl>
      </section>
      <section>
        <h3>Cache activity estimates</h3>
        <dl class="rows">
          <dt>Re-billed tokens</dt><dd>{count.format(info.cacheRebilled.tokens)}</dd>
          <dt>Cache misses</dt><dd>{count.format(info.cacheRebilled.misses)}</dd>
          <dt>Re-billed cost in total</dt><dd>{info.cacheRebilled.cost === null ? 'Unavailable' : dollars.format(info.cacheRebilled.cost)}</dd>
        </dl>
      </section>
    </div>
    {#if info.models.length || info.tools?.length}
      <section>
        <h3 id="session-usage">Usage in this chat</h3>
        <div class="table-wrap">
          <table aria-labelledby="session-usage">
            <thead><tr><th>{info.tools?.length ? 'Model or tool' : 'Model'}</th><th>Fresh input</th><th>Cache read</th><th>Cache write</th><th>Output</th><th>Est. cost</th></tr></thead>
            <tbody>
              {#each [...info.models, ...(info.tools ?? [])] as item}
                <tr><th scope="row">{'model' in item ? item.model : 'Tool · ' + item.tool}</th><td>{count.format(item.input)}</td><td>{count.format(item.cached)}</td>
                  <td>{count.format(item.cacheWrite)}</td><td>{count.format(item.output)}</td><td>{dollars.format(item.cost)}</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}
    <section>
      <h3>Session storage</h3>
      <dl class="rows identity"><dt>File</dt><dd>{info.storage}</dd><dt>ID</dt><dd>{info.id}</dd></dl>
    </section>
  {:else if loading}
    <p role="status">Loading session info…</p>
  {/if}
</dialog>

<style>
  .session { width:min(48rem,calc(100% - 2rem)); padding:1.15rem 1.4rem calc(1.2rem + var(--dialog-bottom,0px)); }
  .title-row { display:flex; align-items:center; gap:.6rem; }
  h2 { margin-right:auto; font-size:1rem; }
  .refresh { font-size:.75rem; }
  .metrics { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:.7rem; }
  .metrics dt { font-size:.72rem; }
  .metrics dd { margin:.25rem 0 0; font-size:clamp(1rem,2.7vw,1.45rem); }
  .groups { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:0 2rem; }
  section { margin-top:.8rem; padding-top:.75rem; border-top:1px solid var(--line); }
  h3 { margin:0; font-size:.85rem; }
  .rows { display:grid; grid-template-columns:auto minmax(0,1fr); gap:.25rem .75rem; margin:.5rem 0 0; font-size:.8rem; line-height:1.5; }
  p { margin:.65rem 0; font-size:.8rem; }
  dt,p { color:var(--muted); }
  dd,td { font-variant-numeric:tabular-nums; }
  dd { margin:0; overflow-wrap:anywhere; }
  .rows dd { text-align:end; }
  .identity dd { text-align:start; }
  .table-wrap { overflow-x:auto; }
  table { border-collapse:collapse; width:100%; margin:.55rem 0 .25rem; font-size:.74rem; }
  th,td { padding:.4rem .5rem; text-align:right; white-space:nowrap; }
  th:first-child { padding-left:0; text-align:left; }
  th:last-child,td:last-child { padding-right:0; }
  th { font-weight:500; }
  thead th { color:var(--muted); border-bottom:1px solid var(--line); }
  @media (max-width:760px) { .session { width:100%; padding:1.1rem 1rem calc(1rem + var(--dialog-bottom,0px)); } }
  @media (max-width:36rem) { .groups { grid-template-columns:minmax(0,1fr); } .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); } }
</style>
