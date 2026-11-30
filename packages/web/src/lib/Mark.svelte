<script lang="ts">
  let { size = 44 }: { size?: number } = $props();
</script>

<span class="brand-mark" aria-hidden="true" style:width={size + 'px'} style:height={size + 'px'}></span>
