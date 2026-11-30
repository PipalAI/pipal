<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { createScrollFollower } from './scroll-follow';

  let { name, status, output }: { name: string; status: string; output: string } = $props();
  // A running or failed command is read from its end.
  let fromEnd = $derived(status === 'running' || status === 'failed');
  let autoOpen = $derived((name === 'bash' || name === 'powershell') && fromEnd);
  let open = $derived(autoOpen);
  // A carriage return rewinds to the start of the line, so each progress update replaces the one before it, as in a terminal.
  let text = $derived(output.includes('\r') ? output.split('\n').map(line =>
    line.split('\r').reduce((shown, next) => next + shown.slice(next.length))).join('\n') : output);
  let shown = $state(untrack(() => text));
  let box = $state<HTMLPreElement>();
  let follow = $state(true);
  const trackScroll = createScrollFollower(20);

  // Keep the reader's lines in place when the runtime drops or rewrites output.
  $effect.pre(() => {
    if (!open || !fromEnd) follow = true;
    if (follow || text.startsWith(untrack(() => shown))) shown = text;
  });

  $effect(() => {
    if (!open || !box) return;
    if (!fromEnd) {
      box.scrollTop = 0;
    } else if (follow) {
      void shown;
      box.scrollTop = box.scrollHeight;
      trackScroll(box);
    }
  });
</script>

<details class="tool-activity" bind:open>
  <summary>
    <span class="caret"><Icon name="chevron"/></span>
    <span>{name} <span class="status" class:failed={status === 'failed'}>· {status}</span></span>
  </summary>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable output needs keyboard focus.) -->
  <pre bind:this={box} tabindex="0" onscroll={(event) => {
    if (open && fromEnd) follow = trackScroll(event.currentTarget);
  }}>{shown}</pre>
</details>

<style>
  .tool-activity { line-height:1.5; overflow-wrap:anywhere; }
  summary { display:flex; align-items:center; gap:.5rem; min-height:2.25rem; list-style:none; }
  summary::-webkit-details-marker { display:none; }
  summary:hover { background:var(--tint); }
  summary:focus-visible, pre:focus-visible { outline-offset:-2px; }
  .caret { display:inline-flex; flex:none; color:var(--muted); }
  .caret :global(svg) { width:12px; height:12px; }
  details[open] .caret { transform:rotate(90deg); }
  .status { color:var(--muted); }
  .failed { color:var(--danger); }
  pre { max-height:min(24rem,50dvh); white-space:pre-wrap; }
</style>
