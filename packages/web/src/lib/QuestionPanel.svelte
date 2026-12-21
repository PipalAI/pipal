<script lang="ts">
  import { tick } from 'svelte';
  import { questionAnswerLimit, type QuestionReply } from '@pipal/core/contracts';
  import type { QuestionDraft } from './chat-workspace.svelte';
  import Icon from './Icon.svelte';
  import PromptGuard from './PromptGuard.svelte';

  let { form, disabled, answer }: {
    form: QuestionDraft;
    disabled: boolean;
    answer: (answers: QuestionReply['answers']) => void;
  } = $props();

  const { questions, choices: drafts } = $derived(form);
  const group = $props.id();
  const touch = matchMedia('(hover: none) and (pointer: coarse)');
  let index = $derived(form.index);
  let reviewing = $state(false);
  let folded = $state(false);
  let title = $state<HTMLLegendElement>(), reopen = $state<HTMLButtonElement>(), field = $state<HTMLTextAreaElement>();
  let guard = $state<ReturnType<typeof PromptGuard>>();
  let current = $derived(questions[index]);
  let draft = $derived(drafts[index]);
  let last = $derived(index === questions.length - 1);
  let answers = $derived(drafts.map(({ pick, text }, i) => {
    const count = questions[i].options.length;
    if (!count || pick === count) return text.trim();
    return pick + 1;
  }));
  let tooLong = $derived(typeof answers[index] === 'string' && draft.text.length > questionAnswerLimit);
  let blocked = $derived(disabled || !answers[index] || tooLong);

  async function show(next: number) {
    form.index = next;
    folded = false;
    await tick();
    title?.focus();
  }

  async function skip() {
    folded = true;
    await tick();
    reopen?.focus({ preventScroll: true });
  }

  function advance(event: SubmitEvent) {
    event.preventDefault();
    if (blocked || reviewing) return;
    if (last) answer(answers);
    else {
      // A double tap on Next must not submit a previously filled answer in the same spot.
      if (answers[index + 1]) {
        reviewing = true;
        setTimeout(() => { reviewing = false; }, 350);
      }
      void show(index + 1);
    }
  }

  function keys(event: KeyboardEvent & { currentTarget: HTMLInputElement | HTMLTextAreaElement }) {
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    if (event.key === 'Escape') { event.preventDefault(); void skip(); return; }
    if (event.currentTarget instanceof HTMLInputElement && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
        && /^[1-4]$/.test(event.key) && Number(event.key) <= current.options.length) {
      event.preventDefault();
      if (!event.repeat) {
        draft.pick = Number(event.key) - 1;
        document.getElementById(group + '-' + draft.pick)?.focus();
      }
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.currentTarget === field && touch.matches && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    if (!event.repeat) event.currentTarget.form?.requestSubmit();
  }
</script>

{#if folded}
  <button type="button" class="reopen" bind:this={reopen} onclick={() => show(index)} aria-expanded="false">
    <Icon name="chevron"/><span dir="auto">{current.question}</span>
  </button>
{:else}
  <form class="questions" aria-label="Questions from the assistant" onsubmit={advance}>
    {#key index}
      <div class="scroll">
        <fieldset {disabled}>
          <legend bind:this={title} tabindex="-1">
            {#if questions.length > 1}<small>Question {index + 1} of {questions.length}</small>{/if}
            <span dir="auto">{current.question}</span>
          </legend>
          {#each current.options as option, i}
            <label>
              <input type="radio" name={group} id={group + '-' + i} value={i} bind:group={draft.pick} onkeydown={keys}
                aria-labelledby={group + i} aria-describedby={option.description ? group + 'd' + i : undefined}/>
              <span><span id={group + i} dir="auto">{option.label}</span>
                {#if option.description}<small id={group + 'd' + i} dir="auto">{option.description}</small>{/if}
              </span>
              <kbd aria-hidden="true">{i + 1}</kbd>
            </label>
          {/each}
          {#if current.options.length}
            <label class="other">
              <input type="radio" name={group} value={current.options.length} bind:group={draft.pick} onkeydown={keys}
                onclick={e => { if (e.detail) void tick().then(() => field?.focus()); }}/>
              Write my own
            </label>
          {/if}
          {#if !current.options.length || draft.pick === current.options.length}
            <textarea rows="1" dir="auto" aria-label="Your answer" placeholder="Write an answer…" aria-invalid={tooLong}
              bind:this={field} bind:value={draft.text} onkeydown={keys}
              onpaste={event => guard?.reject(event)} ondrop={event => guard?.reject(event)}></textarea>
            <PromptGuard bind:this={guard}/>
          {/if}
        </fieldset>
      </div>
    {/key}
    {#if tooLong}<p class="error" role="alert">Keep your answer within {questionAnswerLimit.toLocaleString()} characters.</p>{/if}
    <div class="actions">
      <button type="button" onclick={skip} title="Hide questions without sending">{questions.length > 1 ? 'Skip all' : 'Skip'}</button>
      {#if index}<button type="button" {disabled} onclick={() => show(index - 1)}>Back</button>{/if}
      <button class="primary" disabled={blocked || reviewing}>{last ? 'Send answer' : 'Next'}</button>
    </div>
  </form>
{/if}

<style>
  form,.reopen { border:0; border-bottom:1px solid var(--line); background:transparent; font-size:.875rem; }
  form { display:flex; flex-direction:column; min-height:calc(var(--composer-control) + 4.5rem); padding:.25rem .65rem .5rem; }
  .scroll { max-height:min(38dvh,20rem); overflow:auto; overscroll-behavior:contain; }
  fieldset { min-width:0; margin:0; padding:0; border:0; line-height:1.45; overflow-wrap:anywhere; }
  legend { max-width:100%; padding:.5rem .4rem; font:600 1rem/1.45 var(--pipal-font-chat); outline-offset:-2px; }
  small { display:block; font:400 .8rem/1.45 var(--pipal-font); color:var(--muted); }
  legend small { margin-bottom:.25rem; font-weight:550; color:var(--sidebar-accent); }
  label { display:flex; align-items:baseline; gap:.55rem; min-height:var(--composer-control); padding:.4rem;
    font-weight:550; cursor:pointer; border-radius:var(--radius-sm); }
  label:hover,label:has(:checked) { background:var(--tint); }
  .other { color:var(--muted); font-weight:400; }
  kbd { margin-inline-start:auto; visibility:hidden; font:.75rem var(--pipal-font-mono); color:var(--muted); }
  fieldset:has(input:focus-visible) kbd { visibility:visible; }
  @media (pointer:coarse) { kbd { display:none; } }
  input { flex:none; margin:0; accent-color:var(--pipal-accent); }
  fieldset textarea { margin-top:.25rem; max-height:12dvh; padding:.4rem; border:1px solid var(--line); }
  fieldset textarea:focus-visible { outline:2px solid var(--pipal-accent); outline-offset:-2px; }
  .actions,.reopen { display:flex; align-items:center; gap:.4rem; font-size:.8rem; }
  .actions { flex:none; padding-top:.35rem; flex-wrap:wrap; }
  button { min-height:var(--composer-control); padding:.25rem .6rem; }
  .actions button:first-child { margin-inline-end:auto; border:0; color:var(--muted); background:transparent; }
  .reopen { padding-inline:.9rem; color:var(--muted); text-align:start; width:100%; outline-offset:-2px; }
  .reopen span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  @media (pointer:coarse), (max-width:760px) { fieldset textarea { font-size:max(1rem,16px); } }
</style>
