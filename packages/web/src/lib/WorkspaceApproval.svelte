<script lang="ts">
  import { visibleArguments, type WorkspaceApprovalRequest } from '@pipal/core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import { getConversationResync, onMissingUpdate } from './watch-conversation';
  import { multilineArguments, requestedEdit } from './approval-text';
  import EditReview from './EditReview.svelte';
  import { localShellHint } from './workspace-choice';

  let { id, name, approval }: {
    id: string; name: string; approval: WorkspaceApprovalRequest;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  // Each request of a task has its own park. Approving a stale request asks again under the current workspace,
  // with the same task ID and the next park.
  let request = $derived(approval.taskId + '#' + approval.park + (approval.stale ? ':stale' : ''));
  const resync = getConversationResync();
  let confirmed = $state('');
  let decided = $state('');
  let error = $state('');
  let pending = $derived(decided === request && !error);
  let text = $derived(visibleArguments(approval.arguments).arguments);
  let edit = $derived(name === 'edit' && requestedEdit(text));
  let reviewing = $state(false);
  let multiline = $derived(name === 'edit' ? [] : multilineArguments(text));
  let box: HTMLPreElement;
  let more = $state(false);

  function measure() {
    more = box.scrollHeight - box.scrollTop - box.clientHeight > 2;
  }
  $effect(() => {
    void text;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (confirmed === request) return onMissingUpdate(resync);
  });

  async function decide(allow: boolean) {
    // The decision names the request this card shows. Core refuses it when the task waits on another request.
    const { taskId, park } = approval;
    const key = request;
    decided = key;
    error = '';
    try {
      await api(`conversations/${id}/workspace-approvals/${taskId}`, 'POST', { allow, park });
      if (key === request) confirmed = key;
    } catch (cause) {
      if (!handleUnauthorized(cause) && key === request) error = (cause instanceof Error && cause.message) || 'Could not send the decision.';
    }
  }
</script>

<section aria-label="Workspace approval">
  <strong>Approve {name} in {approval.workspaceName ?? 'this workspace'}?</strong>
  {#if approval.location === 'local' && (name === 'bash' || name === 'bash_background')}
    <p class="note">{localShellHint}</p>
  {/if}
  {#if approval.hiddenCharacters || text !== approval.arguments}
    <p class="warning">This request contains hidden or direction-changing characters, shown as \u escapes. Review it carefully before approving.</p>
  {/if}
  {#if approval.stale}
    <p class="note">This request was made under a previous workspace configuration. Deny ends it. Approve asks again under the current workspace, if project access is still enabled.</p>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The tool arguments must be keyboard-scrollable.) -->
  <pre bind:this={box} tabindex="0" onscroll={measure}>{text}</pre>
  {#if more}<p class="note"><span aria-hidden="true">↓ </span>More below. Scroll to review the whole request.</p>{/if}
  {#if decided === request && error}<p class="error" role="alert">{error}</p>{/if}
  {#if edit}
    <details class="review" bind:open={reviewing}>
      <summary>Review {edit.edits.length} replacement{edit.edits.length === 1 ? '' : 's'}</summary>
      {#if reviewing}<EditReview {edit} pending/>{/if}
    </details>
  {:else if multiline.length}
    <details>
      <summary>Read multiline arguments</summary>
      {#each multiline as field}
        <h3>{field.name}</h3>
        <pre>{field.text}</pre>
      {/each}
    </details>
  {/if}
  <div>
    <button type="button" disabled={pending} onclick={() => decide(true)}>Approve</button>
    <button type="button" disabled={pending} onclick={() => decide(false)}>Deny</button>
  </div>
</section>

<style>
  section { display:grid; gap:.6rem; min-width:0; padding:.75rem; border:1px solid var(--line); border-radius:var(--radius); }
  pre { max-height:15rem; margin:0; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; }
  h3 { margin:.6rem 0 .2rem; font-size:.8rem; }
  .warning { padding:.5rem .65rem; border:1px solid var(--danger); border-inline-start-width:4px; color:var(--danger); font-size:.86rem; font-weight:650; }
  .review { scroll-margin-block-end:5rem; }
  .note { color:var(--muted); font-size:.8rem; }
  .error { margin:0; }
  div { display:flex; gap:.5rem; }
</style>
