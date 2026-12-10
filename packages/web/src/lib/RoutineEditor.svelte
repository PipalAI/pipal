<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { messageLimit, sameRoutineCondition, sameSchedule, serviceNamePattern, type Routine, type RoutineCondition, type RoutineInput, type RoutineSchedule } from '@pipal/core/contracts';
  import { ApiError, request } from './api';
  import Icon from './Icon.svelte';
  import { days, frequencyOf, type Frequency } from './routine-schedule';

  const zones = ['UTC', ...Intl.supportedValuesOf('timeZone')];
  let nameInput: HTMLInputElement;
  onMount(() => { void tick().then(() => nameInput?.focus()); });

  let { initial, once, draft, serviceChecks, busy, dirty = $bindable(false), save, cancel, unauthorized }: {
    initial?: Routine; once: boolean; draft: string; serviceChecks: boolean; busy: boolean; dirty?: boolean; save: (input: RoutineInput) => Promise<void>;
    cancel: () => void; unauthorized: (error: ApiError) => void;
  } = $props();
  const original = untrack(() => initial);
  const preset = frequencyOf(original?.schedule);
  const later = new Date(Date.now() + 3600_000);
  const localDefault = new Date(later.getTime() - later.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  const initialPrompt = original?.prompt ?? untrack(() => draft);
  let name = $state(original?.name ?? '');
  let prompt = $state(initialPrompt);
  let frequency = $state<Frequency>(untrack(() => once) ? 'once' : preset.frequency);
  let timezone = $state(original?.schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  let localTime = $state(original?.schedule.kind === 'once' ? original.schedule.localTime : localDefault);
  let expression = $state(original?.schedule.kind === 'cron' ? original.schedule.expression : '0 9 * * 1-5');
  let time = $state(preset.time);
  let day = $state(preset.frequency === 'weekly' ? preset.day : '1');
  let trigger = $state(original?.condition ? 'service' : 'schedule');
  let service = $state(original?.condition?.name ?? '');
  let scope = $state<'system' | 'user'>(original?.condition?.scope ?? 'system');
  let condition: RoutineCondition | undefined = $derived(frequency !== 'once' && trigger === 'service'
    ? { kind: 'service', name: service.trim(), scope } : undefined);
  let schedule: RoutineSchedule = $derived.by(() => {
    const zone = timezone.trim();
    if (frequency === 'once') return { kind: 'once', localTime, timezone: zone };
    const [hour, minute] = time.split(':').map(Number);
    const weekday = frequency === 'daily' ? '*' : frequency === 'weekdays' ? '1-5' : day;
    return { kind: 'cron', timezone: zone, expression: frequency === 'cron' ? expression.trim() : [minute, hour, '*', '*', weekday].join(' ') };
  });
  const startingSchedule = original?.schedule ?? untrack(() => schedule);
  let unchanged = $derived(!!original && sameSchedule(original.schedule, schedule));
  // A paused routine keeps its pause when saved, so its preview shows what resuming now would schedule.
  const paused = original?.state === 'paused';
  let preview = $state<{ at: number; zone: string } | null>(null);
  let issue = $state('');
  let serviceIssue = $derived(condition && !serviceNamePattern.test(condition.name));
  let canSave = $derived(!!name.trim() && !!prompt.trim() && !!(preview || unchanged) && !serviceIssue);
  $effect(() => {
    dirty = name !== (original?.name ?? '') || prompt !== initialPrompt || !sameSchedule(startingSchedule, schedule)
      || !sameRoutineCondition(original?.condition, condition);
  });
  $effect(() => {
    const candidate = schedule;
    issue = '';
    preview = null;
    if (unchanged) {
      if (original?.nextRunAt) preview = { at: original.nextRunAt, zone: candidate.timezone };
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
        const result = await request<{ nextRunAt: number }>('routines/preview', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(candidate), signal
        });
        if (!signal.aborted) preview = { at: result.nextRunAt, zone: candidate.timezone };
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) unauthorized(error);
        else issue = (error instanceof Error && error.message) || 'Could not preview this schedule.';
      }
    }, 180);
    return () => clearTimeout(timer);
  });
</script>

<form onsubmit={event => { event.preventDefault(); if (!busy && canSave) void save({ name, prompt, schedule, ...(condition && { condition }) }); }}>
  <fieldset disabled={busy}>
    <label>Name<input bind:this={nameInput} required maxlength="160" bind:value={name} placeholder="Morning system report"/></label>
    <label>Prompt<textarea rows="3" required maxlength={messageLimit} bind:value={prompt} placeholder="What should Pipal do?"></textarea></label>
    <div class="timing">
    <div class="fields">
      <label>Schedule<span class="select-wrap"><select bind:value={frequency}>
        <option value="once">Once</option><option value="daily">Daily</option><option value="weekdays">Weekdays</option>
        <option value="weekly">Weekly</option><option value="cron">Custom cron</option>
      </select><Icon name="chevron"/></span></label>
      {#if frequency === 'once'}
        <label>Local date and time<input type="datetime-local" step="any" required bind:value={localTime}/></label>
      {:else if frequency === 'cron'}
        <label>Cron expression<input required maxlength="128" bind:value={expression} placeholder="0 9 * * 1-5"/></label>
      {:else}
        {#if frequency === 'weekly'}<label>Day<span class="select-wrap"><select bind:value={day}>
          {#each days as label, i}<option value={String(i)}>{label}</option>{/each}
        </select><Icon name="chevron"/></span></label>{/if}
        <label>Local time<input type="time" required bind:value={time}/></label>
      {/if}
    </div>
    <label>Timezone<input required maxlength="128" list="routine-timezones" bind:value={timezone}/></label>
    <datalist id="routine-timezones">{#each zones as zone}<option value={zone}></option>{/each}</datalist>
    {#if frequency !== 'once' && (serviceChecks || original?.condition)}
      <label>Run prompt<span class="select-wrap"><select bind:value={trigger}>
        <option value="schedule">At each scheduled time</option>
        <option value="service">When a local service changes state</option>
      </select><Icon name="chevron"/></span></label>
      {#if condition}
        <div class="fields">
          <label>Service name<input required maxlength="255" bind:value={service} placeholder="caddy"/></label>
          <label>Service scope<span class="select-wrap"><select bind:value={scope}>
            <option value="system">System</option><option value="user">User</option>
          </select><Icon name="chevron"/></span></label>
        </div>
        {#if service.trim() && serviceIssue}<p class="error" role="alert">Use a systemd service name or launchd label.</p>{/if}
      {/if}
    {/if}
    </div>
    {#if issue}<p class="error" role="alert">{issue}</p>
    {:else if preview !== null}<div class="preview" role="status"><Icon name="calendar"/><span>{paused ? 'If resumed now' : condition ? 'Next check' : 'Next run'}</span>
      <time datetime={new Date(preview.at).toISOString()}>{new Intl.DateTimeFormat(undefined, {
        timeZone:preview.zone, weekday:'short', month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit', timeZoneName:'short'
      }).format(preview.at)}</time></div>
    {:else if !unchanged}<p class="preview" role="status">Checking schedule…</p>{/if}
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
  .select-wrap { display:block; position:relative; }
  select { appearance:none; padding-inline-end:2.1rem; cursor:pointer; }
  .select-wrap :global(svg) { position:absolute; right:.65rem; top:50%; transform:translateY(-50%) rotate(90deg);
    pointer-events:none; color:var(--muted); width:.85rem; }
  .timing { display:grid; gap:.75rem; background:var(--sidebar); border:1px solid var(--line);
    border-radius:var(--radius); padding:.85rem; }
  .fields { display:flex; flex-wrap:wrap; gap:.65rem; }
  .fields label { flex:1 1 7.5rem; }
  .fields label:has(input[type=datetime-local]) { flex-grow:1.5; flex-basis:12rem; }
  .preview { display:flex; align-items:baseline; flex-wrap:wrap; column-gap:.5rem; row-gap:.15rem; font-size:.78rem; }
  .preview :global(svg) { align-self:center; color:var(--pipal-accent); width:.95rem; }
  .preview span,p.preview { color:var(--muted); }
  .preview time { font-weight:550; }
  .error { margin:0; }
  .buttons { display:flex; justify-content:flex-end; gap:.5rem; padding-top:.9rem; border-top:1px solid var(--line); }
  .buttons button { min-height:2.3rem; padding:.4rem .85rem; font-size:.85rem; }
  @media(pointer:coarse) { input,textarea,select { font-size:1rem; min-height:44px; } .buttons button { min-height:44px; } }
</style>
