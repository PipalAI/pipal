<script lang="ts">
  import { messageLimit } from '@pipal/core/contracts';

  let blocked = $state(false);
  const description = $props.id();
  // Allow room for editing, but keep huge pastes out of native layout and synchronous draft storage.
  export function reject(event: ClipboardEvent | DragEvent) {
    const field = event.currentTarget as HTMLTextAreaElement;
    const data = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
    const added = data?.getData('text/plain').length;
    if (!added || field.textLength - (field.selectionEnd - field.selectionStart) + added <= 4 * messageLimit) return false;
    event.preventDefault();
    event.stopPropagation();
    blocked = true;
    return true;
  }
</script>

{#if blocked}
  {let dialog = $state<HTMLDialogElement>()}
  <dialog class="workspace-dialog" aria-label="Too much text" aria-describedby={description}
    bind:this={dialog} {@attach el => el.showModal()} onclose={() => blocked = false}>
    <strong>Too much text</strong>
    <p id={description}>Your draft is unchanged. Paste a smaller section to fit within {messageLimit.toLocaleString()} characters.</p>
    <button class="primary" type="button" onclick={() => dialog?.close()}>Back to editing</button>
  </dialog>
{/if}

<style>
  dialog { padding:1.25rem 1.25rem max(1.25rem, var(--dialog-bottom, 0px)); }
  p { margin:.5rem 0 1rem; line-height:1.5; }
  button { min-height:44px; }
</style>
