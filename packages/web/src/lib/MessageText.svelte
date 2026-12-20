<script module lang="ts">
  let Markdown = $state.raw<typeof import('./Markdown.svelte').default | null>();
  let loading: Promise<void> | undefined;

  export function loadMarkdown() {
    return loading ??= import('./Markdown.svelte').then(
      module => { Markdown = module.default; },
      () => { Markdown = null; }
    );
  }

  // On failure the escaped text is the final layout. Message links can still land on it.
  export function markdownReady() {
    return Markdown !== undefined;
  }
</script>

<script lang="ts">
  let { text }: { text: string } = $props();
</script>

{#if Markdown}
  <Markdown {text}/>
{:else}
  <div class="plain">{text}</div>
{/if}
