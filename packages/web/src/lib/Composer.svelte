<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { formatMessageText, type QuestionReply } from '@pipal/core/contracts';
  import { lengthWarning } from './drafts';
  import type { ChatWorkspace } from './chat-workspace.svelte';
  import { api, ApiError } from './api';
  import { onMissingUpdate } from './watch-conversation';
  import { addAttachment, readAttachment } from './attachments';
  import { slashCommands, slashPrefix, type Action } from './commands';
  import { describeRunError, describeStoppedResponse } from './status-text';
  import { workspaceLabel } from './workspace-choice';
  import ChatGPTUsage from './ChatGPTUsage.svelte';
  import ComposerInput from './ComposerInput.svelte';
  import ContextMeter from './ContextMeter.svelte';
  import Icon from './Icon.svelte';
  import MessageActions from './MessageActions.svelte';
  import RuntimePicker from './RuntimePicker.svelte';

  let { workspace, actions, scrollToLatest, openPanel, openProvider, workspacePicker, children }: {
    workspace: ChatWorkspace;
    actions: Action[];
    scrollToLatest: () => void;
    openPanel: (name: 'session' | 'workspace-settings') => void;
    openProvider: () => void;
    workspacePicker: Snippet;
    children: Snippet;
  } = $props();

  let composer = $state<HTMLTextAreaElement>();
  let runtimePicker: ReturnType<typeof RuntimePicker>;
  const removingSteers = new SvelteSet<string>();
  let { active, runtime, pending, question, busy, composingDisabled, controlsDisabled, report, change, error } = $derived(workspace);
  let { id: selected, current, running, archived: chatArchived, connection, delegations, loadingFiles } = $derived(active);
  let { draft, agent, models: catalog, model, thinkingLevel, activeModel, provider, location: workspaceChoice,
    locations, project, yolo, unavailableReason, invalidProject, draftModelChanged } = $derived(runtime);
  let usingChatGPTPlan = $derived(provider.connected && activeModel?.provider === 'openai');
  let steering = $derived(current?.steering);
  let answerDisabled = $derived(controlsDisabled || !activeModel || loadingFiles || !!(draft.attempt && !draft.attempt.rejected));
  let commands = $derived(slashCommands(actions, executeCommand));
  let schedule = $derived(actions.find(item => item.command === '/schedule' && item.available));
  let attachments = $derived(draft.attachments);
  let hasBinary = $derived(attachments.some(file => file.kind === 'upload'));
  let needsVision = $derived(!activeModel?.supportsImages && attachments.some(file =>
    file.kind === 'upload' && file.mimeType.startsWith('image/')));
  let fileLength = $derived(formatMessageText('', attachments).length);
  let prompt = $derived(draft.text.trim());
  // The prompt and the first file are separated by a blank line when both are present.
  let messageLength = $derived(prompt.length + fileLength + (prompt && fileLength ? 2 : 0));
  let tooLong = $derived(lengthWarning(messageLength));
  let responseStatus = $derived(current?.status === 'stopped' ? describeStoppedResponse(delegations) :
    current?.status === 'idle' && current.resumableRunId && !current.messages.findLast(m => m.role === 'assistant')?.outputLimited
      ? describeRunError('turn limit') :
    current?.status === 'failed' && !current.error ? 'Response failed' : '');
  // A run that reached its time limit failed with an error. A run the user stopped has none.
  let runError = $derived(current?.error ? describeRunError(current.error, current.failureReason) : '');
  let missingFiles = $derived(attachments.some(file => file.kind === 'missing'));
  let canSend = $derived(!!activeModel && !draftModelChanged && !composingDisabled && (!running || (!!steering && !attachments.length)) && !chatArchived
    && !loadingFiles && !needsVision && !missingFiles && !invalidProject && (!!selected || !unavailableReason)
    && (messageLength > 0 || hasBinary) && !tooLong);

  export function focus() {
    composer?.focus({ preventScroll: true });
  }

  export function openRuntime(field: 'model' | 'thinking') {
    runtimePicker?.open(field);
  }

  async function attachFiles(files: File[]) {
    if (!files.length || loadingFiles || busy || chatArchived) return;
    const owner = active;
    owner.loadingFiles = true;
    workspace.error = '';
    const staged = [...attachments];
    try {
      for (const file of files) {
        const added = await readAttachment(file);
        if (owner !== active) return;
        addAttachment(staged, added, draft.text);
      }
      runtime.updateDraft({ ...draft, attachments: staged });
    } catch (e) { if (owner === active) report(e); }
    finally { owner.loadingFiles = false; }
  }

  function executeCommand(action: Action) {
    if (action.available === false) { workspace.error = action.command + ' is unavailable here.'; return; }
    runtime.clearCommand(action.command);
    workspace.error = '';
    return action.run();
  }

  // A response or upload can finish after navigation. Never steal focus from another chat or dialog.
  async function restoreFocus(owner: typeof active | undefined, trigger: Element | null) {
    await tick();
    if (owner === active && (document.activeElement === document.body || document.activeElement === trigger)) focus();
  }
  async function send(event?: SubmitEvent) {
    event?.preventDefault();
    if (loadingFiles || busy) return;
    const action = !attachments.length && actions.find(item => item.command === prompt);
    if (action) return executeCommand(action);
    if (!canSend) return;
    const trigger = document.activeElement, origin = active;
    void tick().then(() => { if (origin === active) scrollToLatest(); });
    await restoreFocus(await workspace.send(), trigger);
  }

  async function runControl(request: () => Promise<unknown>, outstanding: () => boolean) {
    const owner = active, trigger = document.activeElement;
    workspace.error = '';
    try {
      await request();
      if (owner === active) onMissingUpdate(owner.watch?.resync, outstanding);
    } catch (e) {
      // A lost HTTP reply can arrive after the stream has already confirmed the change.
      if (owner === active && (e instanceof ApiError || outstanding())) report(e);
    } finally { await restoreFocus(owner, trigger); }
  }
  // Touch browsers can retarget a click to the next run's button after the pressed one is removed.
  let pressed: HTMLButtonElement | null = null;
  function actionButton(event: MouseEvent) {
    return (event.target as Element).closest('button');
  }
  let pressedCancel: (() => void) | undefined;
  let lastCancel: { x: number; y: number; at: number } | undefined;
  function startPress(event: PointerEvent) {
    pressed = actionButton(event);
    pressedCancel = pressed?.hasAttribute('data-cancel-upload') ? pending?.uploading?.cancel : undefined;
  }
  function guardPress(event: MouseEvent) {
    const button = actionButton(event);
    const { x, y, timeStamp: at } = event;
    // An attachment's Remove button can reappear under a double tap on Cancel.
    const repeat = lastCancel && at - lastCancel.at < 350 && Math.hypot(x - lastCancel.x, y - lastCancel.y) < 16;
    if (event.detail && (repeat || (pressed && pressed !== button))) {
      event.preventDefault();
      event.stopPropagation();
      // Back can swap chats between touch-down and release. Only cancel the original upload.
      if (!repeat && button?.hasAttribute('data-cancel-upload')) pressedCancel?.();
    }
    if (event.detail && pressedCancel) lastCancel = { x, y, at };
    pressed = null;
    pressedCancel = undefined;
  }
  export function stop() {
    if (!running) return;
    const run = current?.runId;
    return runControl(() => api('conversations/' + selected + '/stop' + (run ? '?runId=' + encodeURIComponent(run) : ''), 'POST', {}),
      () => running && current?.runId === run);
  }
  async function resume() {
    const runId = current?.resumableRunId;
    if (!runId || !activeModel || controlsDisabled || chatArchived) return;
    const owner = active;
    owner.busy = true;
    await runControl(async () => {
      try { await api('conversations/' + selected + '/resume', 'POST', { runId, expectedModel: model }); }
      finally { owner.busy = false; }
      await tick();
      if (owner === active) scrollToLatest();
    }, () => current?.resumableRunId === runId);
  }
  function answer(answers: QuestionReply['answers']) {
    if (answerDisabled) return;
    scrollToLatest();
    // Keep focus out of Message. A repeated Enter must never send a separate draft.
    void workspace.answer(answers);
  }

  async function removeSteer(submission: string) {
    removingSteers.add(submission);
    await runControl(() => api(`conversations/${selected}/steering/${submission}`, 'DELETE'),
      () => !!steering?.queued.some(item => item.id === submission));
    removingSteers.delete(submission);
  }
</script>

<footer class="dock"><div class="dock-inner">
  <div class={{ 'resume-status': current?.resumableRunId && !chatArchived }}>
    {#if selected}
      <p class={['connection-status', { 'visually-hidden': connection === 'Connected' && !responseStatus }]} role="status">
        {connection === 'Connected' ? responseStatus || (connection + ' · ' + (current?.status ?? 'opening'))
          : connection === 'Disconnected' ? connection : connection + '…'}
      </p>
    {/if}
    {#if error || question?.error || runError}
      <p role="alert" class="error">
        {error || question?.error || runError}
        {#if !error && usingChatGPTPlan && current?.failureReason === 'quota'}<ChatGPTUsage/>{/if}
      </p>
    {/if}
    {#if current?.resumableRunId && !chatArchived}
      <button type="button" disabled={controlsDisabled || !activeModel} onclick={resume}>Resume response</button>
    {/if}
  </div>
  {#if !busy && draft.attempt && !draft.attempt.rejected && (!error || !selected)}
    <p role="status">Delivery is unconfirmed. Check {selected ? 'this chat' : 'recent chats'} before retrying.</p>
  {/if}
  {#if runtime.unsaved}<p role="status">This browser could not save your draft for reload.</p>{/if}
  {#if tooLong}<p role="alert" class="error" id="message-limit">{tooLong}{fileLength ? ' Shorten the message or remove a file.' : ''}</p>{/if}
  {#if !chatArchived && !busy && model && !activeModel}
    <p role="status" class="error">{model} is unavailable.
      <button type="button" disabled={controlsDisabled} onclick={() => openRuntime('model')}>Choose a model</button>
    </p>
  {:else if !chatArchived && !busy && draftModelChanged && activeModel}
    <p role="status">Confirm the model for this draft.
      <button type="button" disabled={controlsDisabled} onclick={() => runtime.updateDraft({ ...draft, settings: undefined })}>Use {activeModel.name}</button>
    </p>
  {:else if needsVision}
    <p role="status" class="error">Choose an image-capable model or remove the image to send.</p>
  {/if}
  {#if unavailableReason && workspaceChoice}
    <p class="error" role="status">{workspaceLabel(workspaceChoice)} is {unavailableReason}.
      {#if selected}Restore access in Settings or switch workspaces beside the chat title.{:else if locations.length}Choose an available location in Runtime.{/if}
      <button type="button" onclick={() => openPanel('workspace-settings')}>{selected ? 'Open' : 'Review'} workspace settings</button>
    </p>
  {/if}
  {#if invalidProject}<p role="status" class="error">Choose a valid project name in runtime settings.</p>{/if}
  {#if steering?.queued.length}
    <div class="steering-queue" role="status">
      {#each steering.queued as { id, text } (id)}
        {const queuedId = $derived('queued-' + id)}
        <div class="connection-status">
          <span id={queuedId} title={text}>Queued · {text}</span>
          <MessageActions {text} {queuedId}/>
          <button type="button" aria-label="Remove queued message" title="Remove queued message" aria-describedby={queuedId}
            disabled={removingSteers.has(id)} onclick={() => removeSteer(id)}><Icon name="close" /></button>
        </div>
      {/each}
    </div>
    <p class="connection-status" id="stop-queue">Stopping discards queued messages.</p>
  {/if}
  {#if steering && attachments.length}<p role="status" class="connection-status">Files can be sent once this response finishes.</p>{/if}
  <div data-pipal-region="composer" class="composer">
    {#if question}
      {#key question}
        {#await import('./QuestionPanel.svelte') then { default: QuestionPanel }}
          <QuestionPanel form={question} disabled={answerDisabled} {answer}/>
        {:catch}
          <div class="plain">{question.text}</div>
          <p role="alert" class="error">Couldn’t load the form. Reply in the message box or reload.</p>
        {/await}
      {/key}
    {/if}
    <form class="message-form" onsubmit={send} onpointerdowncapture={startPress} onclickcapture={guardPress}
      ondragover={event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
      ondrop={event => {
        if (!event.dataTransfer?.types.includes('Files')) return;
        event.preventDefault();
        void attachFiles(Array.from(event.dataTransfer.files));
      }}>
      <ComposerInput bind:element={composer} invalid={!!tooLong} draft={pending?.preview ? { text: '', attachments: [] } : draft}
        update={next => runtime.updateDraft(next)} {loadingFiles} uploading={pending?.uploading} steering={!!steering}
        supportsImages={!!activeModel?.supportsImages} onfiles={attachFiles} {commands} {send} {busy} archived={chatArchived}>
        <RuntimePicker bind:this={runtimePicker} {agent} models={catalog} {activeModel} {model} {thinkingLevel} disabled={controlsDisabled}
          onopen={() => { if (provider.enabled) void runtime.refreshCatalog().catch(report); }}
          location={workspaceChoice === 'none' && !runtime.managed ? undefined : workspaceChoice} {locations} workspaceUnavailable={!!unavailableReason}
          {project} {selected} {yolo} {change} chatGPT={provider.connected}/>
        {#if !selected}{@render workspacePicker()}{/if}
        <div class="extension-actions">{@render children()}</div>
        <div class="send-controls">
          {#if running}
            {#key current?.runId}
              <button class="send stop" type="button" aria-describedby={steering?.queued.length ? 'stop-queue' : undefined} onclick={stop}>
                <Icon name="stop" /> Stop response
              </button>
            {/key}
          {/if}
          {#if current?.contextWindow}
            <ContextMeter window={current.contextWindow} model={current.model} lastFailure={current.lastCompactionFailure} openStats={() => openPanel('session')}/>
          {/if}
          {#if schedule && prompt && activeModel && !draftModelChanged && !running && !busy && !loadingFiles && !slashPrefix.test(prompt)}
            <button class="send schedule" type="button" title={schedule.label} aria-label={schedule.label}
              aria-haspopup="dialog" onclick={schedule.run}><Icon name="calendar"/></button>
          {/if}
          {#key current?.runId}
            {#if steering}
              <button class="primary send steer" title="Queue for the next step" disabled={!canSend}>Steer</button>
            {:else}<button class="primary send" aria-label="Send" title="Send" disabled={!canSend}><Icon name="send" /></button>{/if}
          {/key}
        </div>
      </ComposerInput>
    </form>
  </div>
  {#if !selected && model === 'faux/faux-1'}
    <p class="echo-hint">Local echo repeats your message for testing.
      {#if provider.enabled && !provider.connected}<button type="button" onclick={openProvider}>Connect ChatGPT</button>{/if}
    </p>
  {/if}
</div></footer>
