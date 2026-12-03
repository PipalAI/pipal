<script lang="ts">
  import type { ProfileInfo } from '@pipal/core/contracts';

  let { profiles, profile, disabled, onselect }: {
    profiles: ProfileInfo[];
    profile: string;
    disabled: boolean;
    onselect: (id: string) => void;
  } = $props();

  let row = $state<HTMLDivElement>();
  $effect(() => {
    if (!profile || !row || row.scrollWidth <= row.clientWidth) return;
    const label = row.querySelector('label:has(:checked)');
    if (!label) return;
    const bounds = row.getBoundingClientRect();
    const { left, right } = label.getBoundingClientRect();
    const { paddingLeft, paddingRight } = getComputedStyle(row);
    const start = bounds.left + parseFloat(paddingLeft);
    const end = bounds.right - parseFloat(paddingRight);
    if (left < start) row.scrollLeft += left - start;
    else if (right > end) row.scrollLeft += right - end;
  });
</script>

<div class="profile-row" role="radiogroup" aria-label="New chat profile" bind:this={row}>
  {#each profiles as item (item.id)}
    <label title={item.name}>
      <input type="radio" name="new-chat-profile" value={item.id} checked={profile === item.id}
        {disabled} onchange={() => onselect(item.id)} />
      <span>{item.name}</span>
    </label>
  {/each}
</div>

<style>
  .profile-row { display:flex; flex-wrap:wrap; gap:0 1.15rem; max-height:min(10rem,28dvh); overflow:auto;
    padding-inline:1.25rem; border-bottom:1px solid var(--line); }
  label { position:relative; display:grid; align-items:center; min-height:2.75rem; max-width:100%; padding-inline:.125rem;
    border-block-end:2px solid transparent; color:var(--muted); font-size:.875rem; line-height:1.35; }
  input { position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; cursor:pointer; }
  label span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  label:hover { color:var(--pipal-foreground); }
  label:has(:checked) { border-color:var(--pipal-accent); color:var(--pipal-foreground); font-weight:600; }
  label:has(:focus-visible) { outline:2px solid var(--pipal-accent); outline-offset:-2px; }
  input:disabled { cursor:default; }
  @container (max-width:36rem) {
    .profile-row { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,6.5rem),1fr)); column-gap:.25rem; padding-inline:.75rem; }
    label { text-align:center; }
    @media (pointer:coarse) {
      .profile-row { --profile-padding:.75rem; display:flex; flex-wrap:nowrap; column-gap:1.15rem; padding-inline:var(--profile-padding);
        max-height:none; overflow:auto hidden; scrollbar-width:none; overscroll-behavior-x:contain;
        mask-image:linear-gradient(to right,transparent,#000 var(--profile-padding),#000 calc(100% - var(--profile-padding)),transparent); }
      label { flex:none; max-width:none; }
    }
  }
</style>
