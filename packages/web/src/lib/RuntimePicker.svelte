<script lang="ts">
  import { tick } from 'svelte';
  import { projectAccess, workspaceLabel } from './workspace-choice';
  import Icon from './Icon.svelte';
  import { defaultDevelopmentProject, developmentProjectName } from '@pipal/core/contracts';
  import type { ModelInfo, ProfileInfo, ThinkingLevel, WorkspaceChoice } from '@pipal/core/contracts';

  type Choice = { id: string; name: string; disabled?: boolean };
  let {
    profiles, models, profile, model, thinkingLevel, disabled, usingChatGPTPlan, location, workspaceUnavailable, onlocation, project, projectLocked, onproject, yolo, onyolo, onprofile, onmodel, onthinking
  }: {
    profiles: ProfileInfo[];
    models: ModelInfo[];
    profile: string;
    model: string;
    thinkingLevel: ThinkingLevel | null;
    disabled: boolean;
    usingChatGPTPlan: boolean;
    location?: WorkspaceChoice;
    workspaceUnavailable: boolean;
    onlocation: (id: WorkspaceChoice) => void;
    project?: string;
    projectLocked: boolean;
    onproject: (id: string) => void;
    yolo?: boolean;
    onyolo: (enabled: boolean) => void;
    onprofile: (id: string) => void;
    onmodel: (id: string) => void;
    onthinking: (level: ThinkingLevel | null) => void;
  } = $props();

  const panelId = $props.id();
  function thinkingLabel(level: ThinkingLevel | null) {
    if (!level) return 'Auto';
    return level === 'xhigh' ? 'Extra high' : level[0].toUpperCase() + level.slice(1);
  }
  let trigger: HTMLButtonElement;
  let panel: HTMLDivElement;
  let nameInput = $state<HTMLInputElement>();
  let editingFor = $state('');
  let activeProfile = $derived(profiles.find(item => item.id === profile));
  let access = $derived(projectAccess(activeProfile, location));
  let projects = $derived(access?.projects ?? []);
  let canName = $derived(!projectLocked && !!access?.canCreateProjects);
  let locations = $derived.by((): Choice[] => {
    if (!location) return [];
    if (projectLocked) return [{ id: location, name: workspaceLabel(location) }];
    const choices: Choice[] = (activeProfile?.locations ?? []).map(item => ({
      id: item.id, name: workspaceLabel(item.id) + (item.unavailable ? ' (unavailable)' : ''), disabled: item.unavailable
    }));
    if (!choices.length || location === 'none') choices.push({ id: 'none', name: workspaceLabel('none') });
    if (!choices.some(item => item.id === location)) choices.unshift({ id: location, name: workspaceLabel(location) + ' (disabled)', disabled: true });
    return choices;
  });
  let hasWorkspace = $derived(!!location && location !== 'none');
  let destination = $derived(location && [workspaceLabel(location), project].filter(Boolean).join(' · '));
  let projectNames = $derived.by(() => {
    if (projectLocked) return project ? [project] : [];
    if (canName) return [defaultDevelopmentProject, ...projects.filter(id => id !== defaultDevelopmentProject)];
    return projects;
  });
  let selectedProject = $derived(canName && editingFor === profile ? '' : projectNames.find(id => id === project) ?? '');
  let naming = $derived(canName && (!selectedProject || !projects.includes(selectedProject)));
  let projectOptions = $derived(projectNames.map(id => ({ id, name: id }))
    .concat(canName ? [{ id: '', name: 'New project…' }] : []));
  async function chooseProject(id: string) {
    editingFor = id ? '' : profile;
    if (id) return onproject(id);
    onproject(projects.includes(defaultDevelopmentProject) ? '' : defaultDevelopmentProject);
    await tick();
    nameInput?.focus();
    nameInput?.select();
  }
  let activeModel = $derived(models.find(item => item.id === model));
  let modelName = $derived(activeModel?.name ?? (model || '—'));
  let specialistName = $derived(profile === 'chat' ? '' : (activeProfile?.name ?? profile));
  let levels = $derived(activeModel?.reasoning ? activeModel.thinkingLevels : []);
  let thinkingOptions = $derived([
    { id: '', name: thinkingLabel(null) },
    ...levels.map(id => ({ id, name: thinkingLabel(id) }))
  ]);
  let thinkingName = $derived(thinkingLabel(thinkingLevel));
  let runtimeLabel = $derived(['Runtime settings', modelName, specialistName && 'profile ' + specialistName,
    destination || (project && 'project ' + project), levels.length > 0 && 'thinking ' + thinkingName, yolo && 'YOLO'].filter(Boolean).join(', '));

  export function open(field: 'model' | 'thinking' = 'model') {
    if (disabled) return;
    if (!panel.matches(':popover-open')) {
      trigger.focus({ preventScroll:true });
      trigger.click();
    }
    const target = panel.querySelector<HTMLSelectElement>(`select[data-field="${field}"]:enabled`)
      ?? panel.querySelector<HTMLSelectElement>('select:enabled')
      ?? panel.querySelector<HTMLButtonElement>('button');
    target?.focus({ preventScroll:true });
  }
</script>

{#snippet field(label: string, value: string, options: Choice[], update: (id: string) => void)}
  <label>
    <span>{label}</span>
    <span class="select-wrap">
      <select {value} data-field={label.toLowerCase()} disabled={disabled || !options.length || (options.length === 1 && options[0].id === value)}
        onchange={(event) => {
          const next = event.currentTarget.value;
          // The server confirms changes to an existing conversation.
          event.currentTarget.value = value;
          update(next);
        }}>
        {#if !options.some(option => option.id === value)}
          <option {value} disabled>{value || '—'}</option>
        {/if}
        {#each options as item (item.id)}
          <option value={item.id} disabled={item.disabled}>{item.name}</option>
        {/each}
      </select>
    </span>
  </label>
{/snippet}

<button bind:this={trigger} class="runtime-chip" type="button" {disabled} popovertarget={panelId}
  aria-haspopup="dialog" aria-label={runtimeLabel} title={runtimeLabel}>
  <span class="model" class:secondary={hasWorkspace}>{modelName}</span>
  {#if specialistName}
    <span class:secondary={hasWorkspace} aria-hidden="true">·</span>
    <span class="specialist" class:secondary={hasWorkspace}>{specialistName}</span>
  {/if}
  {#if destination || project}
    <span class:secondary={hasWorkspace} aria-hidden="true">·</span>
    <span class="specialist" class:destination={!!destination} title={destination || project}>{destination || project}</span>
  {/if}
  {#if yolo}<span class="yolo">YOLO</span>{/if}
  {#if levels.length}
    <span class="effort">{thinkingName}</span>
  {/if}
  <svg class="chevron" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="m3 4.5 3 3 3-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>
</button>
<div bind:this={panel} id={panelId} popover="auto" class="runtime-panel" role="dialog" aria-label="Runtime settings" aria-describedby={panelId + '-hint'}
  ontoggle={event => { if (event.newState === 'closed') editingFor = ''; }}>
  <div class="panel-heading">
    <div>
      <h2>Runtime</h2>
      <p id={panelId + '-hint'}>Changes apply to the next reply.</p>
    </div>
    <button type="button" aria-label="Close runtime settings" popovertarget={panelId} popovertargetaction="hide"><Icon name="close" /></button>
  </div>
  {@render field('Profile', profile, profiles, onprofile)}
  {#if locations.length && location}
    {@render field('Location', location, locations, id => { editingFor = ''; onlocation(id as WorkspaceChoice); })}
  {/if}
  {#if projectOptions.length}
    {@render field('Project', selectedProject, projectOptions, chooseProject)}
  {/if}
  {#if naming}
    <label>
      <span>Project name</span>
      <input bind:this={nameInput} value={project ?? ''} placeholder={defaultDevelopmentProject} maxlength="64" spellcheck="false"
        {disabled} aria-describedby={panelId + '-project-hint'} aria-invalid={!!project && !developmentProjectName.test(project)}
        oninput={event => { editingFor = profile; onproject(event.currentTarget.value); }}
        onkeydown={event => { if (event.key === 'Enter') { event.preventDefault(); if (developmentProjectName.test(project ?? '')) panel.hidePopover(); } }}>
    </label>
    <p class="project-hint" id={panelId + '-project-hint'}>
      {#if project && !developmentProjectName.test(project)}
        Start with a letter or number. Use letters, numbers, spaces, hyphens or underscores and end with a non-space character.
      {:else if project && projects.includes(project)}
        This chat will use the existing project.
      {:else}
        Your first message creates this project.
      {/if}
    </p>
  {/if}
  {@render field('Model', model, models, onmodel)}
  {#if levels.length}
    {@render field('Thinking', thinkingLevel ?? '', thinkingOptions, id => onthinking(levels.find(level => level === id) ?? null))}
  {/if}
  {#if location ? hasWorkspace && activeProfile?.locations : activeProfile?.workspace}
    <label>
      <span>Workspace approvals</span>
      <span class="select-wrap">
        <select value={yolo ? 'yolo' : 'ask'} disabled={disabled || workspaceUnavailable} onchange={event => {
          const enabled = event.currentTarget.value === 'yolo';
          event.currentTarget.value = yolo ? 'yolo' : 'ask';
          onyolo(enabled);
        }}>
          <option value="ask">Ask before edits and commands</option>
          <option value="yolo">YOLO in this chat</option>
        </select>
      </span>
    </label>
  {/if}
  {#if usingChatGPTPlan}
    <p class="plan-usage">Using ChatGPT plan · <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">Manage usage</a></p>
  {/if}
</div>

<style>
  .plan-usage { margin-top:.8rem; padding-top:.65rem; border-top:1px solid var(--line); font-size:.72rem; color:var(--muted); }
  .plan-usage a { color:var(--pipal-accent); }
  .runtime-chip {
    anchor-name:--pipal-runtime; display:inline-flex; align-items:center; gap:7px; min-width:0;
    max-width:100%; height:var(--composer-control); padding:0 .5rem; background:transparent; border:0;
    font:500 .8rem/1.2 var(--pipal-font); color:var(--muted);
  }
  .runtime-chip svg { flex:none; }
  .runtime-chip:has(+ .runtime-panel:popover-open) {
    background:var(--tint); color:var(--pipal-accent);
  }
  .runtime-chip:has(+ .runtime-panel:popover-open) .chevron { transform:rotate(180deg); }
  .model,.specialist { max-width:24ch; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .destination { max-width:38ch; }
  .model { color:var(--pipal-foreground); font-weight:600; }
  .effort { border-inline-start:1px solid var(--line); padding-inline-start:7px; }
  .yolo {
    flex:none; padding:1px 5px; border:1px solid var(--danger); border-radius:var(--radius-sm);
    color:var(--danger); font-size:.7rem; font-weight:700; letter-spacing:.04em;
  }
  .runtime-panel {
    border-radius:var(--radius); width:min(22.5rem, calc(100vw - 2rem)); max-height:70dvh; padding:14px;
    border:2px solid var(--pipal-foreground); color:var(--pipal-foreground); background:var(--pipal-background);
    font:500 .8rem/1.5 var(--pipal-font);
  }
  @supports (bottom:anchor(top)) {
    .runtime-panel {
      position-anchor:--pipal-runtime; inset:auto; margin:0;
      left:anchor(left); bottom:calc(anchor(--pipal-composer top) + 8px);
      top:8px; margin-top:auto; max-height:stretch;
    }
  }
  .panel-heading { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; margin-bottom:13px; }
  .panel-heading h2 { font-size:.8125rem; line-height:1.5; font-weight:700; }
  .panel-heading p { margin-top:2px; font-size:.72rem; line-height:1.45; color:var(--muted); }
  .panel-heading button {
    flex:none; display:grid; place-items:center; width:32px; height:32px; padding:0;
    border:1px solid var(--control-border); background:var(--surface); color:var(--muted);
  }
  .runtime-panel label { display:grid; gap:3px; }
  .runtime-panel label + label { margin-top:9px; }
  .runtime-panel label > span:first-child { font-size:.7rem; font-weight:650; color:var(--muted); }
  .select-wrap { position:relative; }
  .select-wrap::after {
    content:""; position:absolute; top:50%; right:14px; width:6px; height:6px; margin-top:-5px;
    border:solid var(--muted); border-width:0 1.5px 1.5px 0; transform:rotate(45deg); pointer-events:none;
  }
  .runtime-panel select, .runtime-panel input {
    appearance:none; display:block; width:100%; min-height:34px; padding:6px 34px 6px 11px;
    font:400 .78rem/1.4 var(--pipal-font); color:var(--pipal-foreground); cursor:pointer;
    background:color-mix(in srgb,var(--pipal-foreground) 4%,var(--pipal-background));
    border:1px solid var(--control-border); border-radius:var(--radius-sm);
  }
  .runtime-panel input { cursor:text; padding-right:11px; }
  .project-hint { margin:3px 0 9px; color:var(--muted); font-size:.72rem; }
  .runtime-panel select:hover:enabled { border-color:var(--muted); }
  .runtime-panel select:disabled { color:var(--muted); cursor:default; }
  .select-wrap:has(select:disabled)::after { display:none; }
  @container (max-width:32rem) { .effort, .secondary { display:none; } }
  @media (max-width:760px) {
    .runtime-chip { gap:5px; padding-inline:5px; }
    .runtime-panel {
      inset:auto .5rem max(.5rem, env(safe-area-inset-bottom)); width:auto; margin:0; max-height:calc(100dvh - 1.5rem);
    }
    .runtime-panel select, .runtime-panel input { min-height:44px; font-size:1rem; }
  }
  @media (pointer:coarse) {
    .panel-heading button, .runtime-panel select { min-height:44px; }
  }
</style>
