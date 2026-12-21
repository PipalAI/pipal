<script lang="ts">
  import type { Draft } from './attachments';
  import type { UploadProgress } from './message-delivery';
  import { getAbortSignal, tick, type Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import PromptGuard from './PromptGuard.svelte';
  import { slashPrefix } from './commands';
  import { apiPath } from './api';

  let {
    element = $bindable(), draft, update, invalid, commands, send, busy, archived, steering,
    onfiles, loadingFiles, uploading, supportsImages, children
  }: {
    element?: HTMLTextAreaElement;
    draft: Draft;
    invalid: boolean;
    update: (draft: Draft) => void;
    commands: { command: string; label: string; run: () => void }[];
    send: () => void;
    busy: boolean;
    archived: boolean;
    steering: boolean;
    uploading?: UploadProgress;
    supportsImages: boolean;
    onfiles: (files: File[]) => void;
    loadingFiles: boolean;
    children: Snippet;
  } = $props();

  const touch = matchMedia('(hover: none) and (pointer: coarse)');
  const listId = $props.id();
  let picker: HTMLInputElement;
  let guard: ReturnType<typeof PromptGuard>;
  let attachButton: HTMLButtonElement;
  let { text: value, attachments } = $derived(draft);
  let filesDisabled = $derived(busy || archived || loadingFiles);
  let showSuggestions = $state(false);
  let composing = $state(false);
  let highlighted = $state('');
  let matches = $derived(showSuggestions && !filesDisabled && !attachments.length && !composing && slashPrefix.test(value)
    ? commands.filter(item => item.command.startsWith(value.toLowerCase())) : []);
  let first = $derived(matches[0]);
  // Archiving pauses routines. Never preselect it for an incomplete command.
  let active = $derived(matches.find(item => item.command === highlighted)
    ?? (first?.command === '/archive' && value.toLowerCase() !== first.command ? undefined : first));
  const optionId = (command: string) => listId + '-' + command.slice(1);

  const preview = (file: File) => (image: HTMLImageElement) => {
    const url = URL.createObjectURL(file);
    image.src = url;
    return () => URL.revokeObjectURL(url);
  };
  // Uploads are served with no-store. Move the loaded image to avoid fetching it again.
  const enlarge = (trigger: HTMLButtonElement) => (dialog: HTMLDialogElement) => {
    const image = trigger.querySelector('img')!;
    dialog.append(image);
    dialog.showModal();
    // Release focus before same-chat history navigation targets a message.
    window.addEventListener('popstate', () => dialog.close(), { capture: true, signal: getAbortSignal() });
    return () => trigger.append(image);
  };
  function paste(event: ClipboardEvent) {
    if (guard.reject(event)) return;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length || filesDisabled) return;
    if (!event.clipboardData?.types.includes('text/plain')) event.preventDefault();
    onfiles(files);
  }
  function resetSuggestions() {
    showSuggestions = element === document.activeElement;
    highlighted = '';
  }
  function keys(event: KeyboardEvent) {
    if (composing || event.isComposing || event.keyCode === 229) return;
    const modified = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    if (event.key === 'Enter' && !event.shiftKey) {
      if (touch.matches && !modified && !first) return;
      event.preventDefault();
      if (event.repeat || filesDisabled) return;
      if (!first || modified) send();
      else if (active) active.run();
      else showSuggestions = false;
      return;
    }
    if (!first || modified) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const start = active ? matches.indexOf(active) : step === 1 ? -1 : 0;
      const index = (start + step + matches.length) % matches.length;
      highlighted = matches[index].command;
      void tick().then(() => document.getElementById(optionId(highlighted))?.scrollIntoView({ block: 'nearest' }));
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      if (event.key === 'Escape') event.stopPropagation();
      else update({ ...draft, text: (active ?? first).command });
      showSuggestions = false;
    }
  }
</script>

{#if first}
  <div class="suggestions" id={listId} role="listbox" aria-label="Slash commands">
    {#each matches as item (item.command)}
      <button type="button" role="option" tabindex="-1" id={optionId(item.command)}
        aria-selected={item === active} onmousedown={event => event.preventDefault()}
        onclick={() => item.run()}>
        <strong>{item.command}</strong> <span>{item.label}</span>
      </button>
    {/each}
  </div>
{/if}
<div class="composer-body">
  {#if attachments.length}
    <ul class="attachments" aria-label="Attached files">
      {#each attachments as file, index (file)}
        <li>
          {#if file.kind === 'upload' && file.mimeType.startsWith('image/')}
            {let trigger = $state<HTMLButtonElement>()}
            <button type="button" class="preview" aria-haspopup="dialog" aria-label={'Preview ' + file.name} onclick={e => trigger = e.currentTarget}>
              {#if file.file}<img alt={file.name} {@attach preview(file.file)}/>
              {:else}<img alt={file.name} src={apiPath('uploads/' + file.uploadId)}/>{/if}
            </button>
            {#if trigger}
              {let dialog: HTMLDialogElement}
              <dialog bind:this={dialog} class="workspace-dialog" aria-label={'Preview ' + file.name} closedby="any"
                ondrop={event => { event.preventDefault(); event.stopPropagation(); }}
                {@attach enlarge(trigger)} onclose={() => trigger = undefined}>
                <header>
                  <span title={file.name}>{file.name}</span>
                  <button type="button" class="dialog-close" aria-label="Close preview" onclick={() => dialog.close()}>
                    <Icon name="close"/>
                  </button>
                </header>
              </dialog>
            {/if}
          {:else}<Icon name="page"/>{/if}
          <span title={file.name}>{file.name}</span>
          {#if file.kind === 'missing'}<small>Reattach to send</small>
          {:else if file.kind === 'upload' && file.mimeType === 'application/pdf'}
            <small>{supportsImages ? 'Page text and images' : 'Page text only'}</small>
          {/if}
          <button type="button" class="remove-file" aria-label={'Remove ' + file.name}
            disabled={filesDisabled} onclick={() => { update({ ...draft, attachments: attachments.filter((_, i) => i !== index) }); attachButton.focus(); }}>
            <Icon name="close"/>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if uploading}
    <div class="file-status">
      <span role="status">{uploading.total > 1 ? `Uploading… ${uploading.completed} of ${uploading.total} complete` : 'Uploading file…'}</span>
      {#key uploading.cancel}
        <button type="button" data-cancel-upload onclick={uploading.cancel}>Cancel upload</button>
      {/key}
    </div>
  {:else if loadingFiles}<div class="file-status" role="status">Reading files…</div>{/if}
  <textarea aria-label="Message" aria-autocomplete="list" aria-haspopup="listbox"
    aria-controls={first ? listId : undefined} aria-activedescendant={active ? optionId(active.command) : undefined}
    aria-invalid={invalid} aria-describedby={invalid ? 'message-limit' : undefined}
    rows="1" bind:this={element} {value} oninput={event => { resetSuggestions(); update({ ...draft, text: event.currentTarget.value }); }}
    placeholder={archived ? 'Restore this conversation to send a message.' : steering ? 'Steer the response…' : 'Write a message…'}
    readonly={busy} disabled={archived} onkeydown={keys} onpaste={paste} ondrop={event => guard.reject(event)}
    onfocus={resetSuggestions} onblur={() => showSuggestions = false}
    oncompositionstart={() => composing = true} oncompositionend={() => composing = false}></textarea>
  <PromptGuard bind:this={guard}/>
  <div class="controls">
    <input type="file" hidden multiple aria-label="Choose text files, images, or PDFs" bind:this={picker} disabled={filesDisabled}
      onchange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (files.length && !filesDisabled) onfiles(files);
      }}/>
    <button type="button" class="attach-files" title="Attach files" aria-label="Attach files"
      bind:this={attachButton} disabled={filesDisabled} onclick={() => picker.click()}>
      <Icon name="paperclip"/>
    </button>
    {@render children()}
  </div>
</div>

<style>
  .suggestions { position:absolute; z-index:2; bottom:calc(100% + .4rem); inset-inline:0;
    max-height:min(40dvh, 23rem); overflow-y:auto; overscroll-behavior:contain; padding:.3rem;
    border:2px solid var(--control-border); border-radius:var(--radius); background:var(--surface); }
  .suggestions button { display:flex; align-items:baseline; gap:.8rem; width:100%; padding:.45rem .65rem; text-align:left;
    font-size:.8rem; border:0; background:transparent; }
  button[aria-selected="true"] { box-shadow:inset 2px 0 var(--pipal-accent); background:var(--tint); }
  .suggestions button:hover { background:var(--tint); }
  strong { flex:none; }
  .suggestions span { color:var(--muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .attach-files, .remove-file, .preview { display:inline-grid; place-items:center; flex:none; padding:0; color:var(--muted); background:transparent; border:0; }
  .attach-files { width:var(--composer-control); height:var(--composer-control); }
  .attach-files:hover:enabled { color:var(--pipal-foreground); }
  .attachments { display:flex; flex-wrap:wrap; gap:.35rem; max-height:20dvh; overflow-y:auto; list-style:none; margin:0; padding:.35rem; }
  .attachments li { display:flex; align-items:center; gap:.35rem; min-width:0; max-width:100%; padding-inline:.5rem .1rem; background:var(--sidebar);
    border:1px solid var(--line); border-radius:var(--radius-sm); font-size:.76rem; }
  .attachments li > :global(svg) { flex:none; color:var(--muted); }
  .attachments span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .preview { cursor:zoom-in; }
  .attachments img { display:block; width:100%; max-height:calc(85dvh - 6rem); object-fit:contain; }
  .preview img, .preview, .remove-file { width:28px; height:28px; }
  .workspace-dialog { padding:.5rem .75rem max(.75rem, var(--dialog-bottom, 0px)); }
  @media (min-width:761px) { .workspace-dialog { width:fit-content; } }
  dialog header { display:flex; align-items:center; justify-content:space-between; gap:.5rem; margin-bottom:.5rem; }
  .dialog-close { flex:none; width:var(--composer-control); height:var(--composer-control); }
  .attachments small { color:var(--muted); font-size:.7rem; }
  .file-status { display:flex; align-items:center; gap:.65rem; padding:.25rem .5rem; color:var(--muted); font-size:.76rem; }
  .file-status button { min-height:var(--composer-control); color:var(--pipal-foreground); }
  @media (pointer:coarse), (max-width:760px) {
    .suggestions button { min-height:var(--composer-control); align-items:center; }
    .remove-file, .preview { width:var(--composer-control); height:var(--composer-control); }
  }
</style>
