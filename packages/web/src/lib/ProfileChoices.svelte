<script lang="ts">
  import type { ProfileInfo } from '@pipal/core/contracts';

  let { profiles, profile, disabled, onselect }: {
    profiles: ProfileInfo[];
    profile: string;
    disabled: boolean;
    onselect: (id: string) => void;
  } = $props();
</script>

<div class="profile-row" role="radiogroup" aria-label="New chat profile">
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
  }
</style>
