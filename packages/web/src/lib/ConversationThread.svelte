<script lang="ts">
  import { getAbortSignal, onDestroy, tick, untrack, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { Delegation } from '@pipal/core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import { onMissingUpdate, setConversationResync } from './watch-conversation';
  import { createScrollFollower } from './scroll-follow';
  import type { ChatWorkspace } from './chat-workspace.svelte';
  import DelegateTranscript from './DelegateTranscript.svelte';
  import { loadMarkdown, markdownReady } from './ChatEntry.svelte';
  import Icon from './Icon.svelte';
  import SentMessage from './SentMessage.svelte';
  import TranscriptView from './TranscriptView.svelte';
  import WebArtifact from './WebArtifact.svelte';
  import WorkspaceApproval from './WorkspaceApproval.svelte';

  let { workspace, onmissing, children }: { workspace: ChatWorkspace; onmissing: () => void; children: Snippet } = $props();
  let { preview, report } = $derived(workspace);
  // Keyed by selection, so late callbacks always refer to the old chat.
  const owner = untrack(() => workspace.active);
  const { transcript: chat, id: selected } = owner;
  setConversationResync(() => owner.watch?.resync());
  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());
  const followsTranscript = createScrollFollower(72);
  let transcript: HTMLDivElement;
  let ready = $derived(!!chat.snapshot);

  $effect(() => {
    if (markdownReady()) return;
    // Preload the formatter on the first draft or alongside an existing chat's snapshot.
    const { text, attachments } = workspace.runtime.draft;
    if (selected || preview || attachments.length || (text && !text.startsWith('/'))) void loadMarkdown();
  });

  // Follow new snapshots after message rendering. Scrolling near the end alone should not move the reader.
  $effect(() => {
    if (!chat.snapshot || !untrack(() => owner.follow)) return;
    markdownReady(); // Formatting the same snapshot may change its height.
    void tick().then(() => {
      if (!lifetime.signal.aborted && owner.follow) scrollToLatest();
    });
  });

  export function scrollToLatest() {
    owner.jump = undefined;
    transcript.scrollTop = transcript.scrollHeight;
    // A reader can scroll before the programmatic scroll event arrives.
    followsTranscript(transcript);
    owner.follow = true;
  }
  let transcriptHeight: number | undefined;
  function resizeTranscript(height: number) {
    if (transcriptHeight !== undefined && height !== transcriptHeight && selected && transcript && owner.follow) scrollToLatest();
    transcriptHeight = height;
  }

  function focusApproval() {
    scrollToLatest();
    // The dialog that held the focused button is gone, so focus moves to the request.
    const card = transcript.querySelector<HTMLElement>('section[aria-label="Workspace approval"]');
    if (!card) return onmissing();
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
  }

  type HistorySource = 'earlier' | 'gap' | 'link';
  const unauthorized = getUnauthorizedHandler();
  let pageError = $state.raw<{ source: HistorySource; text: string }>();
  let history = $state.raw<{ source: HistorySource; done: Promise<void> }>();
  let pagingDisabled = $derived(workspace.busy || !!history);

  // A replacement link cancels its predecessor. Manual reads belong to the chat.
  function loadHistory(source: HistorySource, read: (signal: AbortSignal) => Promise<void>, ownerSignal = lifetime.signal) {
    if (history) return history.done;
    pageError = undefined;
    const signal = AbortSignal.any([ownerSignal, AbortSignal.timeout(30_000)]);
    const done = read(signal).catch(cause => {
      if (ownerSignal.aborted || unauthorized(cause)) return;
      const text = cause instanceof Error ? cause.message : 'Could not load history.';
      if (source === 'link') workspace.error ||= text;
      else pageError = { source, text };
    }).finally(() => history = undefined);
    history = { source, done };
    return done;
  }

  function loadOlder() {
    return loadHistory('earlier', async signal => {
      const cursor = chat.before;
      if (!cursor) return;
      const page = await chat.fetchEarlier(selected, cursor, signal);
      if (signal.aborted) return;
      // Measure both values before the browser can anchor the old rows during layout.
      const { scrollTop, scrollHeight } = transcript;
      chat.prepend(page, cursor);
      await tick();
      if (signal.aborted) return;
      transcript.scrollTop = scrollTop + transcript.scrollHeight - scrollHeight;
      followsTranscript(transcript);
    });
  }

  async function loadLater({ currentTarget: button }: MouseEvent & { currentTarget: HTMLButtonElement }) {
    const gap = button.parentElement!;
    // A trailing tool may be replaced by a group as this page joins the previous one.
    const flow = gap.parentElement!;
    const index = button.matches(':focus-visible') ? Array.prototype.indexOf.call(flow.children, gap) : -1;
    const top = transcript.scrollTop;
    const following = owner.follow;
    await loadHistory('gap', signal => chat.readExcerpt(selected, signal));
    await tick();
    if (lifetime.signal.aborted || owner.jump) return;
    // A send or a jump to Latest can resume following while this page loads.
    if (!following && owner.follow) return scrollToLatest();
    if (index < 0 || transcript.scrollTop !== top || document.activeElement !== document.body) return;
    const first = flow.children[index] ?? flow.lastElementChild;
    if (first instanceof HTMLElement && first !== gap) {
      first.tabIndex = -1;
      first.focus();
    } else button.focus(); // A page can contain only internal entries.
  }

  // Only the latest destination should take focus when the first snapshot arrives.
  $effect(() => {
    if (!owner.jump || !ready) return;
    if (owner.jump === 'approval') focusApproval();
    else void jumpToMessage(owner.jump.messageId, getAbortSignal());
  });

  async function jumpToMessage(id: string, signal: AbortSignal) {
    const trigger = document.activeElement;
    await tick();
    if (history) await history.done;
    const anchor = () => document.getElementById('message-' + id);
    if (!signal.aborted && !anchor()) {
      await loadHistory('link', request => chat.readExcerpt(selected, request, id), signal);
      await tick();
    }
    // Page while the formatter loads. Position the link once the layout settles.
    if (!signal.aborted && !markdownReady()) {
      await loadMarkdown();
      await tick();
    }
    if (signal.aborted) return;
    owner.jump = undefined;
    const target = anchor();
    const active = document.activeElement;
    const restoreFocus = active === document.body || (active === trigger && !(active instanceof HTMLTextAreaElement && active.value));
    if (target) {
      target.scrollIntoView({ block: 'center' });
      owner.follow = followsTranscript(transcript);
      target.tabIndex = -1;
      if (restoreFocus) target.focus({ preventScroll: true });
      target.animate([{ outline: '2px solid var(--pipal-accent)' }, { outline: '2px solid transparent' }], 1900);
    } else {
      scrollToLatest();
      workspace.error ||= 'Could not show that message in this chat.';
      if (restoreFocus) onmissing();
    }
  }

  const expandedDelegates = new SvelteSet<string>();
  const cancellingDelegates = new SvelteSet<string>();
  async function cancelDelegation({ conversationId, assignmentId }: Delegation) {
    const id = selected;
    if (!id || !assignmentId || cancellingDelegates.has(assignmentId)) return;
    workspace.error = '';
    cancellingDelegates.add(assignmentId);
    try {
      await api(`conversations/${id}/delegations/${conversationId}/cancel`, 'POST', { assignmentId });
      onMissingUpdate(owner.watch?.resync, () => !!owner.delegations?.some(task =>
        task.conversationId === conversationId && task.assignmentId === assignmentId &&
        (task.status === 'running' || task.status === 'waiting')));
    } catch (cause) { if (!lifetime.signal.aborted) report(cause); }
    finally { cancellingDelegates.delete(assignmentId); }
  }
</script>

{#snippet delegateActivity(child: Delegation, live: boolean, result?: string)}
  {const { title: name, conversationId, assignmentId, status } = $derived(child)}
  {const expanded = $derived(expandedDelegates.has(conversationId))}
  {const waiting = $derived(live && !!child.approvals?.length)}
  <div class="delegation">
    <div class="delegation-head">
      <button type="button" aria-expanded={expanded} onclick={() => {
        if (expanded) expandedDelegates.delete(conversationId);
        else expandedDelegates.add(conversationId);
      }}><span class="disclosure"><Icon name="chevron"/></span><span class="delegate-title" title={name}>{name} transcript</span> <span class={['delegate-status', { attention: waiting }]}>· {waiting ? 'waiting for approval' : status}</span></button>
      {#if live && assignmentId && status !== 'stopping'}
        {#key assignmentId}
          <button class="delegate-cancel" type="button" aria-label={'Cancel task: ' + name} disabled={cancellingDelegates.has(assignmentId)} onclick={() => cancelDelegation(child)}>Cancel</button>
        {/key}
      {/if}
    </div>
    {#if expanded}
      {#key conversationId}
        <DelegateTranscript id={conversationId} {name} {live} failure={status === 'failed' ? result : undefined}/>
      {/key}
    {:else if waiting}
      <div class="delegate-approvals">
        {#each child.approvals ?? [] as { name, approval } (approval.taskId)}
          <WorkspaceApproval id={conversationId} {name} {approval}/>
        {/each}
      </div>
    {/if}
  </div>
  {#each child.artifacts ?? [] as artifact (artifact.id)}<WebArtifact {artifact}/>{/each}
{/snippet}

<div class="thread-area">
  <div data-pipal-region="transcript" data-pipal-message-links class="transcript" bind:this={transcript}
    bind:clientHeight={null, resizeTranscript} onscroll={event => {
      // A queued scroll from the previous location must not resume following during a jump.
      if (!owner.jump) owner.follow = followsTranscript(event.currentTarget);
    }}>
    {#if !selected && !preview}
      {@render children()}
    {:else}
      <div class="thread transcript-flow">
        {#if chat.before}
          <button disabled={pagingDisabled} onclick={loadOlder}>{history?.source === 'earlier' ? 'Loading earlier messages…' : 'Load earlier messages'}</button>
          {#if pageError?.source === 'earlier'}<p role="alert" class="error">{pageError.text}</p>{/if}
        {/if}
        <TranscriptView transcript={chat} {delegateActivity} connected={owner.connection === 'Connected'} anchor>
          {#snippet gap()}
            <div class="history-gap">
              <button disabled={pagingDisabled} onclick={loadLater}>{history?.source === 'gap' ? 'Loading messages…' : 'Load messages in between'}</button>
              {#if pageError?.source === 'gap'}<span role="alert" class="error">{pageError.text}</span>{/if}
            </div>
          {/snippet}
        </TranscriptView>
        {#if preview}
          <article class="user">
            <SentMessage speaker="You" text={preview.text} pendingFiles={preview.files}
              delivery={preview.messageId ? 'Sent' : 'Sending…'}/>
          </article>
        {/if}
      </div>
    {/if}
  </div>
  {#if ready && !owner.follow}
    <button class="jump" title="Latest message" aria-label="Latest message" onclick={scrollToLatest}>
      <Icon name="down"/><span>Latest message</span>
    </button>
  {/if}
</div>
