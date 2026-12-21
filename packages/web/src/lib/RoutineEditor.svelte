<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { sameRoutineCondition, sameSchedule, serviceNamePattern, type Routine, type RoutineCondition, type RoutineInput, type RoutineSchedule } from '@pipal/core/contracts';
  import { api, getUnauthorizedHandler } from './api';
  import type { Draft } from './attachments';
  import { draftTitle, lengthWarning } from './drafts';
  import { browserTimezone } from './dates';
  import Icon from './Icon.svelte';
  import PromptGuard from './PromptGuard.svelte';
  import { days, week, frequencyOf, type Frequency } from './routine-schedule';

  const zones = ['UTC', ...Intl.supportedValuesOf('timeZone')];
  let nameInput: HTMLInputElement;
  let guard: ReturnType<typeof PromptGuard>;
  let dateInput = $state<HTMLInputElement>();
  onMount(() => { void tick().then(() => (source && initialName ? dateInput : nameInput)?.focus()); });

  let { initial, draft, serviceChecks, busy, dirty = $bindable(false), save, cancel }: {
    initial?: Routine; draft?: Draft; serviceChecks: boolean; busy: boolean; dirty?: boolean; save: (input: RoutineInput) => Promise<void>;
    cancel: () => void;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const original = untrack(() => initial);
  const preset = frequencyOf(original?.schedule);
  const later = new Date(Date.now() + 3600_000);
  const localDefault = new Date(later.getTime() - later.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  const source = untrack(() => draft);
  const initialPrompt = original?.prompt ?? source?.text ?? '';
  const initialName = original?.name ?? draftTitle(initialPrompt);
  let name = $state(initialName);
  let prompt = $state(initialPrompt);
  let frequency = $state<Frequency>(source ? 'once' : preset.frequency);
  let timezone = $state(original?.schedule.timezone ?? browserTimezone() ?? '');
  let localTime = $state(original?.schedule.kind === 'once' ? original.schedule.localTime : localDefault);
  let expression = $state(preset.frequency === 'cron' && original?.schedule.kind === 'cron' ? original.schedule.expression : '');
  let time = $state(preset.time);
  let day = $state(preset.frequency === 'weekly' ? preset.day : '1');
  let missingDays = $derived(frequency === 'weekly' && !day);
  let trigger = $state(original?.condition ? 'service' : 'schedule');
  let service = $state(original?.condition?.name ?? '');
  let scope = $state<'system' | 'user'>(original?.condition?.scope ?? 'system');
  let condition: RoutineCondition | undefined = $derived(frequency !== 'once' && trigger === 'service'
    ? { kind: 'service', name: service.trim(), scope } : undefined);
  let presetCron = $derived.by(() => {
    if (!time || missingDays) return '';
    // The runtime compares expressions literally. Preserve spacing, padding and order on unrelated edits.
    if (original?.schedule.kind === 'cron' && frequency === preset.frequency && time === preset.time
      && (frequency !== 'weekly' || day === preset.day)) return original.schedule.expression;
    const [hour, minute] = time.split(':').map(Number);
    const weekday = frequency === 'weekly' ? day : frequency === 'weekdays' ? '1-5' : '*';
    return [minute, hour, '*', '*', weekday].join(' ');
  });
  let schedule: RoutineSchedule = $derived(frequency === 'once'
    ? { kind: 'once', localTime, timezone: timezone.trim() }
    : { kind: 'cron', expression: frequency === 'cron' ? expression.trim() : presetCron, timezone: timezone.trim() });

  const dayButtons: HTMLButtonElement[] = [];
  let dayTab = $state(0);
  function moveDay(event: KeyboardEvent, index: number) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    dayButtons[(index + step + week.length) % week.length].focus();
  }
  function toggleDay(value: string) {
    const selected = day ? day.split(',') : [];
    day = (selected.includes(value) ? selected.filter(d => d !== value) : [...selected, value].sort()).join(',');
  }

  let previousOnceTime = '';
  let suggestedCron = '';
  let customFields: { time: string; day: string } | undefined;
  function chooseFrequency(next: Frequency) {
    // Visiting Once or changing only its date should leave the recurring clock alone.
    const onceTime = localTime.slice(11, 16);
    if (next === 'once') previousOnceTime = onceTime;
    if (frequency === 'once' && onceTime && onceTime !== previousOnceTime) time = onceTime;
    if (frequency === 'cron') {
      const parsed = frequencyOf(schedule);
      customFields = undefined;
      if (parsed.frequency !== 'cron') {
        time = parsed.time;
        if (parsed.frequency === 'weekly') day = parsed.day;
        customFields = { time, day };
      }
    }
    // Keep typed cron across preset visits. Regenerate only a suggestion or a pattern the user edited via its fields.
    if (next === 'cron' && (!expression || expression === suggestedCron
      || (customFields && (customFields.time !== time || customFields.day !== day)))) {
      suggestedCron = presetCron;
      expression = suggestedCron;
    }
    frequency = next;
  }
  const startingSchedule = original?.schedule ?? untrack(() => schedule);
  let scheduleChanged = $derived(!sameSchedule(startingSchedule, schedule));
  let unchanged = $derived(!!original && !scheduleChanged);
  // A paused routine keeps its pause when saved, so its preview shows what resuming now would schedule.
  const paused = original?.state === 'paused';
  const dateOptions = {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
  } as const;
  let preview = $state.raw<{ times: number[]; zone: string } | null>(null);
  let expanded = $state(false);
  let issue = $state('');
  let serviceIssue = $derived(condition && !serviceNamePattern.test(condition.name));
  let tooLong = $derived(lengthWarning(prompt.length));
  let canSave = $derived(!!name.trim() && !!prompt.trim() && !tooLong && !!(preview || unchanged) && !serviceIssue);
  $effect(() => {
    dirty = name !== initialName || prompt !== initialPrompt || scheduleChanged
      || !sameRoutineCondition(original?.condition, condition);
  });
  $effect(() => {
    const candidate = schedule;
    issue = '';
    preview = null;
    if (missingDays) return;
    if (unchanged && !paused) {
      if (original?.nextRunAt) preview = { times: [original.nextRunAt], zone: candidate.timezone };
      return;
    }
    const missing = !candidate.timezone ? 'Choose a timezone.'
      : candidate.kind === 'once' ? !candidate.localTime && 'Choose a date and time.'
      : frequency === 'cron' ? !candidate.expression && 'Enter a cron expression.'
      : !/^\d\d:\d\d/.test(time) && 'Choose a time.';
    if (missing) { issue = missing; return; }
    const signal = getAbortSignal();
    const timer = setTimeout(async () => {
      try {
        const { nextRunAt, following = [] } = await api<{ nextRunAt: number; following?: number[] }>('routines/preview', 'POST', candidate, signal);
        if (!signal.aborted) preview = { times: [nextRunAt, ...following], zone: candidate.timezone };
      } catch (error) {
        if (!signal.aborted && !handleUnauthorized(error)) issue = (error instanceof Error && error.message) || 'Could not preview this schedule.';
      }
    }, 180);
    return () => clearTimeout(timer);
  });
</script>

<form onsubmit={event => { event.preventDefault(); if (!busy && canSave) void save({ name, prompt, schedule, ...(condition && { condition }) }); }}>
  <fieldset disabled={busy}>
    <label>Name<input bind:this={nameInput} required maxlength="160" bind:value={name} placeholder="Morning system report"/></label>
    <label>Prompt<textarea rows="3" required bind:value={prompt} placeholder="What should Pipal do?"
      onpaste={event => guard.reject(event)} ondrop={event => guard.reject(event)}
      aria-invalid={!!tooLong} aria-describedby={tooLong ? 'routine-prompt-limit' : undefined}></textarea></label>
    <PromptGuard bind:this={guard}/>
    {#if tooLong}<p role="alert" class="error" id="routine-prompt-limit">{tooLong}</p>{/if}
    {#if source?.attachments.length}
      <p class="preview">Only the text will be scheduled. Your draft and files will stay in the composer.</p>
    {/if}
    <div class="timing">
    <div class="fields">
      <label>Schedule<span class="select-wrap"><select bind:value={() => frequency, chooseFrequency}>
        <option value="once">Once</option><option value="daily">Daily</option><option value="weekdays">Weekdays</option>
        <option value="weekly">Weekly</option><option value="cron">Custom cron</option>
      </select></span></label>
      {#if frequency === 'once'}
        <label>Local date and time<input bind:this={dateInput} type="datetime-local" step="any" required bind:value={localTime}/></label>
      {:else if frequency === 'cron'}
        <label>Cron expression<input required maxlength="128" bind:value={expression} placeholder="0 9 * * 1-5"/></label>
      {:else}
        <label>Local time<input type="time" required bind:value={time}/></label>
      {/if}
    </div>
    {#if frequency === 'weekly'}
      <div class="days" role="toolbar" aria-label="Days of the week">
        {#each week as i, index}
          <button type="button" aria-label={days[i]} aria-pressed={day.includes(String(i))}
            bind:this={dayButtons[index]} tabindex={dayTab === index ? 0 : -1}
            onfocus={() => dayTab = index} onkeydown={event => moveDay(event, index)}
            onclick={() => toggleDay(String(i))}>{days[i].slice(0, 3)}</button>
        {/each}
      </div>
      {#if missingDays}<p class="error" role="alert">Choose at least one day.</p>{/if}
    {/if}
    <label>Timezone<input required maxlength="128" list="routine-timezones" bind:value={timezone}/></label>
    <datalist id="routine-timezones">{#each zones as zone}<option value={zone}></option>{/each}</datalist>
    {#if frequency !== 'once' && (serviceChecks || original?.condition)}
      <label>Run prompt<span class="select-wrap"><select bind:value={trigger}>
        <option value="schedule">At each scheduled time</option>
        <option value="service">On service state change</option>
      </select></span></label>
      {#if condition}
        <div class="fields">
          <label>Local service name<input required maxlength="255" bind:value={service} placeholder="caddy"/></label>
          <label>Service scope<span class="select-wrap"><select bind:value={scope}>
            <option value="system">System</option><option value="user">User</option>
          </select></span></label>
        </div>
        {#if service.trim() && serviceIssue}<p class="error" role="alert">Use a systemd service name or launchd label.</p>{/if}
      {/if}
    {/if}
    </div>
    {#if issue}<p class="error" role="alert">{issue}</p>
    {:else if preview !== null}
      {const scheduled = $derived(new Intl.DateTimeFormat(undefined, { ...dateOptions, timeZone: preview.zone }))}
      {const local = $derived(new Intl.DateTimeFormat(undefined, dateOptions))}
      <div class="preview">
        <div role="status">
          <span><Icon name="calendar"/>{paused ? 'If resumed now' : condition ? 'Next check' : 'Next run'}</span>
          <div>
            {#each expanded ? preview.times : preview.times.slice(0, 1) as at}
              {const when = $derived(scheduled.format(at))}
              {const here = $derived(local.format(at))}
              <time datetime={new Date(at).toISOString()}>{when}{#if here !== when}<span>Your time · {here}</span>{/if}</time>
            {/each}
          </div>
        </div>
        {#if preview.times.length > 1}
          <button type="button" aria-expanded={expanded} onclick={() => expanded = !expanded}>
            {expanded ? 'Show less' : condition ? 'More checks' : 'More runs'}
          </button>
        {/if}
      </div>
    {:else if !missingDays && (!unchanged || paused)}<p class="preview" role="status">Checking schedule…</p>{/if}
    <div class="buttons"><button type="button" onclick={cancel}>Cancel</button>
      <button class="primary" disabled={!canSave}>{original ? 'Save changes' : frequency === 'once' ? 'Schedule message' : 'Create routine'}</button>
    </div>
  </fieldset>
</form>

<style>
  fieldset { margin:0; padding:0; border:0; display:grid; gap:1rem; min-width:0; }
  label { display:grid; gap:.38rem; font-size:.8rem; font-weight:600; min-width:0; }
  input,textarea,select { box-sizing:border-box; width:100%; min-width:0; min-height:2.45rem; padding:.5rem .65rem;
    border:1px solid var(--control-border); border-radius:var(--radius-sm); color:var(--pipal-foreground);
    background:var(--pipal-background); font:400 .875rem/1.4 var(--pipal-font); }
  input::placeholder,textarea::placeholder { color:var(--muted); opacity:.8; }
  :is(input,textarea,select):focus-visible { outline:2px solid var(--pipal-accent); outline-offset:1px; }
  textarea { resize:vertical; min-height:4.5rem; }
  select { cursor:pointer; }
  .timing { display:grid; gap:.75rem; background:var(--sidebar); border:1px solid var(--line);
    border-radius:var(--radius); padding:.85rem; }
  .fields { display:flex; flex-wrap:wrap; gap:.65rem; }
  .fields label { flex:1 1 7.5rem; }
  .fields label:has(select,input[type=time],input[type=datetime-local]) { flex-basis:max-content; }
  .days { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:.3rem; }
  .days button { min-height:2.15rem; padding:0; border-color:var(--control-border); font-size:.8rem; outline-offset:1px; }
  .days button[aria-pressed=true] { color:var(--palette-on); background:var(--pipal-accent); border-color:var(--pipal-accent);
    font-weight:700; text-decoration:underline; text-underline-offset:.25em; }
  .preview { display:flex; align-items:start; gap:.5rem; font-size:.78rem; }
  .preview [role=status] { display:flex; flex:1; align-items:start; flex-wrap:wrap; column-gap:.5rem; row-gap:.25rem; }
  .preview [role=status] > span { display:flex; align-items:center; gap:.5rem; }
  .preview :global(svg) { color:var(--pipal-accent); width:.95rem; }
  .preview span,p.preview { margin:0; color:var(--muted); }
  .preview time { display:block; font-weight:550; }
  .preview time span { display:block; font-weight:400; }
  .preview time + time { margin-top:.4rem; }
  .preview button { color:var(--pipal-accent); background:transparent; border:0; padding:.35rem; margin:-.35rem; }
  @media(max-width:28rem) {
    .preview:has(button) { display:grid; grid-template-columns:1fr auto; }
    .preview [role=status] { grid-area:1 / 1 / 2 / -1; display:grid; }
    .preview button { grid-area:1 / 2; }
  }
  @media(pointer:coarse) { .preview button { min-height:44px; margin-block:-.75rem; } }
  .error { margin:0; }
  .buttons { display:flex; justify-content:flex-end; gap:.5rem; padding-top:.9rem; border-top:1px solid var(--line); }
  .buttons button { min-height:2.3rem; padding:.4rem .85rem; font-size:.85rem; }
  @media(max-width:23rem) {
    .timing { margin-inline:-1rem; padding-inline:1rem; border-inline:0; border-radius:0; }
  }
  @media(pointer:coarse) { input,textarea,select { font-size:1rem; min-height:44px; } .days button,.buttons button { min-height:44px; } }
</style>
