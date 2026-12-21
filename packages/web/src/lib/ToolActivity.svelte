<script lang="ts">
  import { visibleArguments } from '@pipal/core/contracts';
  import { requestedEdit } from './approval-text';
  import EditReview from './EditReview.svelte';
  import Icon from './Icon.svelte';
  import { createScrollFollower } from './scroll-follow';
  import { toolOutcome, toolPurpose, toolText } from './tool-summary';

  let { name, status, output, args }: { name: string; status: string; output: string; args?: string } = $props();
  let purpose = $derived(toolPurpose(name, args));
  // A running or failed command is read from its end.
  let fromEnd = $derived(status === 'running' || status === 'failed');
  let autoOpen = $derived((name === 'bash' || name === 'powershell') && fromEnd);
  let open = $derived(autoOpen);
  let compact = $derived(!open && (status === 'completed' || status === 'done' || status === 'result'));
  let argsOnly = $derived(status === 'call' || status === 'not run');
  let body = $derived(argsOnly && args ? visibleArguments(args).arguments : output);
  let text = $derived(toolText(body));
  let preview = $derived(!open && !argsOnly && text ? toolOutcome(name, text, status === 'failed') : '');
  let shown = '';
  let box: HTMLPreElement;
  let follow = $state(true);
  const trackScroll = createScrollFollower(20);

  $effect(() => {
    if (!open || !fromEnd) follow = true;
    if (shown !== text) {
      // Append in place to preserve selections. Hold rewrites while reading earlier lines.
      if (open && box.firstChild instanceof Text && text.startsWith(shown)) {
        box.firstChild.appendData(text.slice(shown.length));
      } else if (follow) box.textContent = text;
      else return;
      shown = text;
    }

    if (!open) return;
    if (!fromEnd) {
      box.scrollTop = 0;
    } else if (follow) {
      box.scrollTop = box.scrollHeight;
      trackScroll(box);
    }
  });
</script>

<details class="tool-activity" bind:open>
  <summary class={['activity-heading', { compact }]}>
    <span class="caret"><Icon name="chevron"/></span>
    <span class="tool" title={name}>{name} <span class={['status', { 'visually-hidden': compact, failed: status === 'failed' }]}>· {status}</span></span>
    {#if purpose || preview}
      <span class="milestone">
        {#if purpose}<strong>{purpose}</strong>{/if}
        {#if preview}<span class="preview">{preview}</span>{/if}
      </span>
    {/if}
    {#if compact}<span class="success" title="Completed"><Icon name="check"/></span>{/if}
  </summary>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable output needs keyboard focus.) -->
  <pre bind:this={box} tabindex="0" onscroll={(event) => {
    if (open && fromEnd) follow = trackScroll(event.currentTarget);
  }}></pre>
  {#if open && args && !argsOnly}
    {#if name === 'edit' && (status === 'completed' || status === 'failed')}
      {const edit = $derived(requestedEdit(args))}
      {#if edit}<EditReview {edit}/>{/if}
    {/if}
    <details class="arguments">
      <summary>Arguments</summary>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (The complete arguments need keyboard scrolling.) -->
      <pre tabindex="0">{visibleArguments(args).arguments}</pre>
    </details>
  {/if}
</details>

<style>
  .tool-activity { line-height:1.5; overflow-wrap:anywhere; }
  .tool-activity > summary { gap:.5rem; min-height:2.25rem; }
  summary:hover { background:var(--tint); }
  .arguments summary:focus-visible, pre:focus-visible { outline-offset:-2px; }
  .caret { flex:none; color:var(--muted); }
  .milestone { flex:1; display:grid; gap:.12rem; min-width:0; }
  .milestone > * { display:-webkit-box; -webkit-line-clamp:2; line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
  .milestone strong { color:var(--pipal-foreground); font-weight:550; }
  .preview, .tool { color:var(--muted); }
  summary:not(.compact) .tool:has(+ .milestone) { order:1; flex:none; max-width:38%; font-size:.72rem; text-align:end; }
  .compact .tool, .compact .milestone { display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .compact .tool { font-weight:600; color:var(--pipal-foreground); }
  .compact .tool:has(+ .milestone) { max-width:40%; }
  .compact .milestone > * { display:inline; color:var(--muted); font-weight:400; }
  .compact strong + .preview::before { content:' · '; }
  .success { display:flex; flex:none; margin-inline-start:auto; color:var(--syntax-green); }
  .status { color:var(--muted); }
  .failed { color:var(--danger); }
  pre { max-height:min(24rem,50dvh); white-space:pre-wrap; }
  .arguments { margin:0; border:0; border-top:1px solid var(--line); border-radius:0; }
</style>
