<script lang="ts">
  import type { UiContext } from '../../lib/ui-extensions';
  import Notes from './Notes.svelte';
  import { notesAvailable } from './notes/commands';

  let { context }: { context: UiContext } = $props();
</script>

<!-- Mount the panel and its selection listeners only when the host serves notes. -->
{#if notesAvailable(context)}
  <Notes {context} />
{/if}
