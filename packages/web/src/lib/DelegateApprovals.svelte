<script lang="ts">
  import type { Delegation } from '@pipal/core/contracts';
  import type { ApiError } from './api';
  import WorkspaceApproval from './WorkspaceApproval.svelte';

  // A running specialist's workspace requests while its transcript stays collapsed. They arrive with the
  // parent chat's snapshot and belong to the specialist's conversation.
  let { delegation, unauthorized }: { delegation: Delegation; unauthorized: (error: ApiError) => void } = $props();
</script>

<div class="delegate-approvals">
  {#each delegation.approvals ?? [] as { name, approval } (approval.taskId)}
    <WorkspaceApproval id={delegation.conversationId} {name} {approval} {unauthorized}/>
  {/each}
</div>

<style>
  .delegate-approvals { display:grid; gap:.8rem; padding:.8rem; border-top:1px solid var(--line); }
</style>
