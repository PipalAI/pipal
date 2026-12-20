<script lang="ts">
  import { replacement, type requestedEdit } from './approval-text';

  let { edit, pending = false }: { edit: NonNullable<ReturnType<typeof requestedEdit>>; pending?: boolean } = $props();
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (One keyboard scroll target for the entire request.) -->
<section aria-label="Requested replacements" tabindex="0"
  {@attach node => { if (pending) node.parentElement?.scrollIntoView({ block: 'nearest' }); }}>
  <h3>{#if !pending}<span>Requested replacements</span>{/if}<code>{edit.path}</code></h3>
  {#each edit.edits as {oldText, newText}, i}
    {const pair = $derived(replacement(oldText, newText))}
    {#if edit.edits.length > 1 || pair.escaped}
      <strong>Replacement {i + 1} of {edit.edits.length}{pair.escaped ? ' · JSON strings' : ''}</strong>
    {/if}
    {#snippet field(label: string, change: string, empty: boolean)}
      <dt>{label}</dt>
      <dd>{#if empty}<i>Empty string</i>{:else}<code>{pair.prefix}<mark>{change}</mark>{pair.suffix}</code>{/if}</dd>
    {/snippet}
    <dl>
      {@render field('Find', pair.find, !oldText && !pair.escaped)}
      {@render field('Replace with', pair.insert, !newText && !pair.escaped)}
    </dl>
  {/each}
</section>

<style>
  section { max-height:min(26rem,50dvh); overflow:auto; overflow-wrap:anywhere; border-top:1px solid var(--line); padding:.6rem .75rem; line-height:1.5; font-size:.8rem; }
  section:focus-visible { outline-offset:-2px; }
  h3 { display:flex; flex-wrap:wrap; gap:.3rem .7rem; font-size:inherit; margin:0; }
  h3 code { white-space:break-spaces; font-weight:500; }
  strong { display:block; margin:.65rem 0 .3rem; font-weight:550; color:var(--muted); }
  dl { display:grid; grid-template-columns:6rem minmax(0,1fr); margin:.3rem 0 0; gap:.3rem .5rem; }
  dt, dd { --tone:var(--danger); }
  dt:last-of-type, dd:last-of-type { --tone:var(--syntax-green); }
  dt { color:var(--tone); font-weight:600; }
  dd { margin:0; white-space:break-spaces; }
  mark { background:color-mix(in srgb,var(--tone) 18%,transparent); color:inherit; font-weight:650; }
  i { color:var(--muted); }
  @container (max-width:32rem) {
    dl { grid-template-columns:minmax(0,1fr); gap:.1rem; }
    dt:last-of-type { margin-top:.35rem; }
  }
</style>
