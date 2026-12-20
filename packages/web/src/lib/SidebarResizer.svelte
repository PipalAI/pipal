<script lang="ts">
  import { onMount } from 'svelte';

  let { shellWidth, resize }: { shellWidth: number; resize: (width: number) => void } = $props();

  const defaultWidth = 260;
  const minimum = 220;
  const storageKey = 'pipal.sidebarWidth';
  let preferred = $state(defaultWidth);
  let preview = $state<number>();
  // An open panel can narrow the shell. Keep room for the chat without changing the saved width.
  let maximum = $derived(shellWidth ? Math.max(minimum, Math.min(560, Math.floor(shellWidth * .45), shellWidth - 360)) : 560);
  function clamp(value: number) { return Math.max(minimum, Math.min(maximum, Math.round(value))); }
  let width = $derived(clamp(preview ?? preferred));
  let drag: { id: number; startX: number; startWidth: number } | undefined;

  $effect(() => resize(width));
  onMount(() => {
    try {
      const saved = Number(localStorage.getItem(storageKey));
      if (Number.isFinite(saved) && saved >= minimum && saved <= 560) preferred = saved;
    } catch { /* Resizing still works when storage is unavailable. */ }
  });

  function save(value: number) {
    preferred = clamp(value);
    try {
      if (preferred === defaultWidth) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, String(preferred));
    } catch { /* Keep the width for this visit. */ }
  }
  function start(event: PointerEvent & { currentTarget: HTMLElement }) {
    if (!event.isPrimary || event.button !== 0 || drag) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, startX: event.clientX, startWidth: width };
    preview = width;
  }
  function move(event: PointerEvent) {
    if (drag?.id === event.pointerId) preview = drag.startWidth + event.clientX - drag.startX;
  }
  function end(event: PointerEvent) {
    if (drag?.id !== event.pointerId) return;
    if (event.type === 'pointerup') save(drag.startWidth + event.clientX - drag.startX);
    drag = undefined;
    preview = undefined;
  }
  function keys(event: KeyboardEvent) {
    if (drag) return;
    switch (event.key) {
      case 'ArrowLeft': save(width - 16); break;
      case 'ArrowRight': save(width + 16); break;
      case 'Home': save(minimum); break;
      case 'End': save(maximum); break;
      default: return;
    }
    event.preventDefault();
  }
</script>

<!-- A focusable ARIA window splitter uses the separator role and arrow keys. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div class={['divider', { dragging: preview !== undefined }]} role="separator" tabindex="0"
  aria-label="Sidebar width" aria-controls="workspace-navigation" aria-orientation="vertical"
  aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={width} aria-valuetext={width + ' pixels'}
  title="Drag to resize sidebar · Double-click to reset" onpointerdown={start} onpointermove={move}
  onpointerup={end} onpointercancel={end} onlostpointercapture={end} onkeydown={keys} ondblclick={() => save(defaultWidth)}></div>

<style>
  .divider { position:absolute; inset:0 -5px 0 auto; z-index:2; width:10px; cursor:col-resize; touch-action:none; user-select:none; }
  .divider::after { content:""; position:absolute; inset:0 auto 0 4px; width:2px; background:var(--pipal-accent); opacity:0; }
  .divider:hover::after,.divider:focus-visible::after,.divider.dragging::after { opacity:1; }
  .divider:focus-visible { outline:0; }
  @media (max-width:760px) { .divider { display:none; } }
</style>
