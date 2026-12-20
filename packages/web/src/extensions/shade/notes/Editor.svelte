<script module>
  export { Draft } from './draft.svelte.js';
</script>

<script>
  import { tick } from 'svelte';
  import { highlight, editorBlocks, renderMarkdown, toggleTask, toggleTaskAt, wrapSelection, continueList, shiftLines, isListLine } from './markdown.js';

  let { draft, preview, wrapCode, changed, save, busy = false } = $props();
  let textarea = $state();
  let scroller;
  let composing = $state(false);
  let previous = [];

  function blocks(text) {
    previous = editorBlocks(text, previous);
    return previous;
  }

  export function focus(edit = true) {
    (edit && textarea ? textarea : scroller)?.focus({ preventScroll: true });
  }

  function keys(event) {
    if (event.isComposing || event.altKey || busy) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const { value, selectionStart: start, selectionEnd: end } = textarea;
    let edit;
    if (mod && key === 's') {
      event.preventDefault();
      save();
      return;
    }
    if (mod && (key === 'b' || key === 'i')) edit = wrapSelection(value, start, end, key === 'b' ? '**' : '_');
    else if (mod && key === 'enter') edit = toggleTaskAt(value, start);
    else if (!mod && !event.shiftKey && key === 'enter' && start === end) edit = continueList(value, start);
    else if (!mod && key === 'tab' && (isListLine(value, start) || value.slice(start, end).includes('\n'))) {
      edit = shiftLines(value, start, end, event.shiftKey);
    }
    if (!edit) return;
    event.preventDefault();
    textarea.setSelectionRange(edit.from, edit.to);
    const expected = value.slice(0, edit.from) + edit.insert + value.slice(edit.to);
    // Browsers expose a native undo transaction for insertText.
    if (!document.execCommand('insertText', false, edit.insert) || textarea.value !== expected) {
      textarea.value = expected;
      draft.body = expected;
      changed();
    }
    textarea.setSelectionRange(...edit.select);
  }

  async function check(event) {
    if (busy || !(event.target instanceof HTMLInputElement)) return;
    const line = Number(event.target.dataset.line);
    const edit = toggleTask(draft.body, line);
    if (edit) {
      const container = event.currentTarget;
      const focused = event.target === document.activeElement;
      draft.body = draft.body.slice(0, edit.from) + edit.insert + draft.body.slice(edit.to);
      changed();
      // Rendering the updated Markdown replaces the focused checkbox.
      if (focused) {
        await tick();
        container.querySelector(`input[data-line="${line}"]`)?.focus({ preventScroll:true });
      }
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard readers can scroll a preview containing links or tasks.) -->
<div class="scroll" bind:this={scroller} tabindex={preview ? 0 : -1} role="region" aria-label={preview ? 'Note preview' : 'Note content'}>
  {#if preview}
    <div class={['preview', { wrapped:wrapCode }]} onchange={check}>
      {@html renderMarkdown(draft.body) || '<p>Nothing to preview yet.</p>'}
    </div>
  {:else}
    <div class={['editor', { composing }]}>
      <div aria-hidden="true" class="paint">
        {#each blocks(draft.body) as block (block)}
          <div>{@html highlight(block.text, block.fence)}</div>
        {/each}
      </div>
      <textarea aria-label="Note" placeholder="Title on the first line, then your notes…" readonly={busy}
        spellcheck="true" bind:this={textarea} value={draft.body}
        oninput={e => { draft.body = e.currentTarget.value; changed(); }}
        oncompositionstart={() => composing = true} oncompositionend={() => composing = false} onkeydown={keys}></textarea>
    </div>
  {/if}
</div>

<style>
  .scroll { flex:1; min-height:0; min-width:0; overflow:auto; overscroll-behavior:contain; }
  .scroll:focus-visible,.scroll:has(textarea:focus-visible) { outline:2px solid var(--note-accent-ink); outline-offset:-2px; }
  .editor { position:relative; min-height:100%; }
  textarea,.paint { margin:0; border:0; padding:1rem 1.1rem 3rem; font:400 var(--shade-code,.8125rem)/1.65 var(--pipal-font-mono);
    letter-spacing:0; white-space:pre-wrap; overflow-wrap:anywhere; tab-size:4; font-variant-ligatures:none;
    font-feature-settings:"liga" 0,"calt" 0; }
  .paint { pointer-events:none; }
  .paint > div:last-child::after { content:" "; } /* Keep the caret line after a final newline. */
  textarea { position:absolute; inset:0; width:100%; height:100%; resize:none; overflow:hidden;
    color:transparent; background:transparent; caret-color:var(--pipal-accent); outline:0; }
  textarea::selection { background:color-mix(in srgb,var(--pipal-accent) 30%,transparent); }
  textarea::placeholder { color:var(--muted); }
  .composing textarea { color:var(--pipal-foreground); }
  .composing .paint { visibility:hidden; }
  .paint :global(.shade-md-heading),.paint :global(.shade-md-box) { color:var(--note-accent-ink); }
  .paint :global(.shade-md-mark),.paint :global(.shade-md-fence),.paint :global(.shade-md-url) { color:var(--muted); }
  .paint :global(.shade-md-code),.paint :global(.shade-md-codeblock) { color:var(--syntax-green); }
  .paint :global(.shade-md-bullet),.paint :global(.shade-md-quote-mark),.paint :global(.shade-md-hr) { color:var(--syntax-gold); }
  .paint :global(.shade-md-bold),.paint :global(.shade-md-heading) { font-weight:bold; }
  .paint :global(.shade-md-link) { color:var(--syntax-blue); text-decoration:underline; }
  .paint :global(.shade-md-strike),.paint :global(.shade-md-done) { color:var(--muted); text-decoration:line-through; }
  .paint :global(.shade-md-italic),.paint :global(.shade-md-quote) { font-style:italic; }
  .preview { padding:1rem 1.1rem 2rem; font-family:var(--pipal-font-chat); font-size:var(--shade-text,.875rem); line-height:var(--shade-leading,1.75); overflow-wrap:anywhere; }
  .preview :global(p) { margin:0 0 .8em; }
  .preview :global(:is(h1,h2,h3,h4,h5,h6)) { margin:1.4em 0 .55em; line-height:1.35; font-size:1em; font-weight:600; }
  .preview :global(h1) { font-size:1.43em; }
  .preview :global(h2) { font-size:1.21em; color:var(--note-accent-ink); }
  .preview :global(h3) { font-size:1.07em; }
  .preview > :global(:first-child) { margin-top:0; }
  .preview :global(blockquote) { margin:1em 0; padding-inline-start:.9rem; border-inline-start:2px solid var(--note-accent-ink); color:var(--muted); }
  .preview :global(hr) { margin:1.5em 0; border:0; border-top:1px solid var(--line); }
  .preview :global(pre) { padding:.85rem .9rem; border:0; background:var(--sidebar);
    font-size:var(--shade-code,.8125rem); line-height:1.65; overflow:auto; }
  .preview.wrapped :global(pre) { white-space:pre-wrap; overflow-wrap:anywhere; }
  .preview :global(:not(pre) > code) { padding:.08em .3em; border:1px solid var(--line); border-radius:var(--radius-sm); background:var(--note-toolbar); font-size:.92em; }
  .preview :global(table) { display:block; overflow-x:auto; overflow-wrap:normal; border-collapse:collapse;
    margin-block:clamp(.875rem,2vw,1.25rem); font-size:var(--shade-code,.8125rem); }
  .preview :global(:is(th,td)) { border-bottom:1px solid var(--line); padding:.55rem clamp(.6rem,1.5vw,.9rem); vertical-align:top; line-height:1.5; }
  .preview :global(:is(th,td):where(:not([align]))) { text-align:start; }
  .preview :global(thead th) { border-top:1px solid var(--line); background:var(--note-toolbar); }
  .preview :global(tr > :first-child) { border-inline-start:1px solid var(--line); }
  .preview :global(tr > :last-child) { border-inline-end:1px solid var(--line); }
  .preview :global(a) { color:var(--note-accent-ink); text-underline-offset:.2em; }
  .preview :global(ul),.preview :global(ol) { margin:.6em 0 .9em; padding-inline-start:1.6rem; }
  .preview :global(li) { margin:.35em 0; }
  .preview :global(.task-list-item) { position:relative; list-style:none; }
  .preview :global(.task-list-item > label) { display:block; cursor:pointer; }
  .preview :global(.task-list-item > label:has(> :checked)) { text-decoration:line-through; color:var(--muted); }
  .preview :global(.task-list-item input) { position:absolute; inset-inline-start:-1.6rem; top:.35em; width:1em; height:1em; margin:0; cursor:pointer; accent-color:var(--pipal-accent); }
  @media (max-width:760px) {
    /* Match the host's minimum text-field size, including Compact mode. */
    textarea,.paint { font-size:max(1rem,16px); }
  }
  @media (forced-colors:active) {
    .paint { visibility:hidden; }
    textarea { color:CanvasText; caret-color:auto; }
  }
</style>
