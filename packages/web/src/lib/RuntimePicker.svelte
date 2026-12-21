<script lang="ts">
  import { tick } from 'svelte';
  import { dockerShellHint, localShellHint, projectAccess, workspaceLabel } from './workspace-choice';
  import ChatGPTUsage from './ChatGPTUsage.svelte';
  import Icon from './Icon.svelte';
  import { defaultDevelopmentProject, developmentProjectName } from '@pipal/core/contracts';
  import type { ConversationPatch, ModelInfo, AgentInfo, ThinkingLevel, WorkspaceChoice } from '@pipal/core/contracts';

  type Choice = { id: string; name: string; disabled?: boolean };
  const approvalOptions = [
    { id: 'ask', name: 'Ask before edits and commands' },
    { id: 'yolo', name: 'YOLO in this chat' }
  ];
  let {
    agent, models, activeModel, model, thinkingLevel, disabled, chatGPT,
    location, locations, workspaceUnavailable, project, selected, yolo, change, onopen
  }: {
    agent?: AgentInfo;
    models: ModelInfo[];
    activeModel?: ModelInfo;
    model: string;
    thinkingLevel: ThinkingLevel | null;
    disabled: boolean;
    chatGPT: boolean;
    location?: WorkspaceChoice;
    locations: Choice[];
    workspaceUnavailable: boolean;
    project?: string;
    selected: string;
    yolo?: boolean;
    change: (patch: ConversationPatch) => Promise<void>;
    onopen: () => void;
  } = $props();

  const panelId = $props.id();
  function thinkingLabel(level: ThinkingLevel | null) {
    if (!level) return 'Auto';
    return level === 'xhigh' ? 'Extra high' : level[0].toUpperCase() + level.slice(1);
  }
  let trigger: HTMLButtonElement;
  let panel: HTMLDivElement;
  let visible = $state(false);
  let review = $state<{ chat: string; from: string; to: string }>();
  let target = $derived(review && review.chat === selected && review.from === model
    ? models.find(item => item.id === review?.to) : undefined);
  let cancel = $state<HTMLButtonElement>();
  function account(provider: string) {
    switch (provider) {
      case 'openai': return chatGPT ? 'ChatGPT' : 'OpenAI API';
      case 'anthropic': return 'Claude API';
      case 'google': return 'Gemini API';
      case 'opencode-go': return 'OpenCode Go';
      case 'openrouter': return 'OpenRouter';
      case 'deepseek': return 'DeepSeek API';
      default: return provider;
    }
  }
  async function selectModel(id: string) {
    const provider = id.split('/', 1)[0];
    if (!selected || provider === 'faux' || provider === model.split('/', 1)[0]) {
      await change({ model: id });
      return;
    }
    review = { chat: selected, from: model, to: id };
    await tick();
    cancel?.focus({ preventScroll: true });
  }

  async function finishReview(next?: ModelInfo) {
    review = undefined;
    if (next) await change({ model: next.id });
    await tick();
    if (panel.matches(':popover-open')) await open();
  }
  let access = $derived(projectAccess(agent, location));
  let canName = $derived(!selected && !!access?.canCreateProjects);
  let hasWorkspace = $derived(!!location && location !== 'none');
  let destination = $derived(location && workspaceLabel(location, project));
  let projectNames = $derived.by(() => {
    if (selected) return project ? [project] : [];
    const projects = access?.projects ?? [];
    return canName ? [defaultDevelopmentProject, ...projects.filter(id => id !== defaultDevelopmentProject)] : projects;
  });
  let modelName = $derived(activeModel?.name ?? (model || '—'));
  let levels = $derived(activeModel?.reasoning ? activeModel.thinkingLevels : []);
  let thinkingOptions = $derived([
    { id: '', name: thinkingLabel(null) },
    ...levels.map(id => ({ id, name: thinkingLabel(id) }))
  ]);
  let thinkingName = $derived(thinkingLabel(thinkingLevel));
  let runtimeLabel = $derived(['Runtime settings', modelName,
    destination || (project && 'project ' + project), levels.length > 0 && 'thinking ' + thinkingName, yolo && 'YOLO'].filter(Boolean).join(', '));

  export async function open(field: 'model' | 'thinking' = 'model') {
    if (disabled) return;
    if (!panel.matches(':popover-open')) {
      trigger.focus({ preventScroll:true });
      trigger.click();
      await tick();
    }
    const target = panel.querySelector<HTMLSelectElement>(`select[data-field="${field}"]:enabled`)
      ?? panel.querySelector<HTMLSelectElement>('select:enabled')
      ?? panel.querySelector<HTMLButtonElement>('button');
    target?.focus({ preventScroll:true });
  }
</script>

{#snippet field(label: string, value: string, options: Choice[], update: (id: string) => void, locked = false, descriptionId?: string)}
  <label>
    <span>{label}</span>
    <span class="select-wrap">
      <select {value} data-field={label.toLowerCase()} aria-describedby={descriptionId} disabled={disabled || locked || !options.length || (options.length === 1 && options[0].id === value)}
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
  <span class="model">{modelName}</span>
  {#if !agent?.locations && (destination || project)}
    <span class={{ secondary: hasWorkspace }} aria-hidden="true">·</span>
    <span class={['detail', { destination }]} title={destination || project}>{destination || project}</span>
  {/if}
  {#if yolo}<span class="yolo">YOLO</span>{/if}
  {#if levels.length}
    <span class="effort">{thinkingName}<span>{' effort'}</span></span>
  {/if}
  <svg class="chevron" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="m3 4.5 3 3 3-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>
</button>
<div bind:this={panel} id={panelId} popover="auto" class="runtime-panel" role="dialog" aria-label="Runtime settings" aria-describedby={panelId + '-hint'}
  onbeforetoggle={event => {
    review = undefined;
    visible = event.newState === 'open';
    if (visible) onopen();
  }}>
  {#if visible && target}
    <div class="review">
      <h2>Switch to {target.name}?</h2>
      <p id={panelId + '-hint'}>
        {target.provider === 'opencode-go' ? 'Future replies' : 'Future replies and scheduled prompts'} can send earlier messages, files and tool results to {account(target.provider)}.
        {#if target.provider === 'opencode-go'}{@render goNotice()}{/if}
      </p>
      <div>
        <button type="button" bind:this={cancel} onclick={() => finishReview()}>Cancel</button>
        <button type="button" class="primary" {disabled} onclick={() => finishReview(target)}>Switch to {account(target.provider)}</button>
      </div>
    </div>
  {:else if visible}
    {@render controls()}
  {/if}
</div>

{#snippet goNotice()}
  Turn off <strong>Use balance</strong> in OpenCode to avoid <a href="https://opencode.ai/docs/console/go/#usage-limits" target="_blank" rel="noreferrer">overage charges</a>.
{/snippet}

{#snippet controls()}
  <div class="panel-heading">
    <div>
      <h2>Runtime</h2>
      <p id={panelId + '-hint'}>Changes apply to the next reply.</p>
    </div>
    <button type="button" aria-label="Close runtime settings" popovertarget={panelId} popovertargetaction="hide"><Icon name="close" /></button>
  </div>
  {#if locations.length && location}
    {@render field('Location', location, locations, id => change({ location: id as WorkspaceChoice }), false, location === 'docker' ? panelId + '-docker' : undefined)}
  {/if}
  {#if location === 'docker'}
    <p class="project-hint" id={panelId + '-docker'}>{dockerShellHint}</p>
  {/if}
  {#if canName}
    <label>
      <span>Project</span>
      <!-- No form has this ID, so the field has no owner and Enter cannot send the composer's draft. -->
      <input form="runtime-project-form" list={panelId + '-projects'} value={project ?? ''} placeholder={defaultDevelopmentProject} maxlength="64" spellcheck="false"
        {disabled} aria-describedby={panelId + '-project-hint'} aria-invalid={!!project && !developmentProjectName.test(project)}
        onfocus={event => event.currentTarget.select()} oninput={event => change({ project: event.currentTarget.value })}>
    </label>
    <datalist id={panelId + '-projects'}>{#each projectNames as name}<option>{name}</option>{/each}</datalist>
    <p class="project-hint" id={panelId + '-project-hint'}>
      {#if project && !developmentProjectName.test(project)}
        Start with a letter or number. Use letters, numbers, spaces, hyphens or underscores and end with a non-space character.
      {:else}
        Clear the field to see all projects, or type a new name to create one on your first message.
      {/if}
    </p>
  {:else if projectNames.length}
    {@render field('Project', project ?? '', projectNames.map(id => ({ id, name: id })), project => change({ project }))}
  {/if}
  {@render field('Model', model, models, selectModel)}
  {#if levels.length}
    {@render field('Thinking', thinkingLevel ?? '', thinkingOptions, id => change({ thinkingLevel: levels.find(level => level === id) ?? null }))}
  {/if}
  {#if location ? hasWorkspace && agent?.locations : agent?.workspace}
    {@render field('Workspace approvals', yolo ? 'yolo' : 'ask', approvalOptions, id => change({ yolo: id === 'yolo' }),
      workspaceUnavailable, location === 'local' ? panelId + '-local' : undefined)}
    {#if location === 'local'}
      <p class="project-hint" id={panelId + '-local'}>YOLO skips approval for edits and commands. {localShellHint}</p>
    {/if}
  {/if}
  {#if activeModel?.provider === 'openai' && chatGPT}
    <p class="plan-usage">Using ChatGPT plan · <ChatGPTUsage/></p>
  {:else if activeModel?.provider === 'opencode-go'}
    <div class="plan-usage">
      {#await import('./OpenCodeUsage.svelte') then { default: OpenCodeUsage }}
        <OpenCodeUsage/>
      {:catch}
        <p>Reload Pipal to check usage.</p>
      {/await}
      {@render goNotice()}
    </div>
  {:else if activeModel && activeModel.provider !== 'faux'}
    <p class="plan-usage">{account(activeModel.provider)} billing</p>
  {/if}
{/snippet}

<style>
  .runtime-panel a { color:var(--pipal-accent); }
  .plan-usage { margin-top:.8rem; padding-top:.65rem; border-top:1px solid var(--line); font-size:.72rem; color:var(--muted); }
  .runtime-chip {
    anchor-name:--pipal-runtime; display:inline-flex; align-items:center; gap:7px; min-width:0;
    max-width:100%; height:var(--composer-control); padding:0 .4rem; background:transparent; border:0;
    font:500 .8rem/1.2 var(--pipal-font); color:var(--muted);
  }
  .runtime-chip svg { flex:none; }
  .runtime-chip:hover:enabled { color:var(--pipal-foreground); }
  .runtime-chip:has(+ .runtime-panel:popover-open) {
    background:var(--tint); color:var(--pipal-accent);
  }
  .runtime-chip:has(+ .runtime-panel:popover-open) .chevron { transform:rotate(180deg); }
  .model,.detail { max-width:24ch; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .destination { max-width:38ch; }
  .model { color:var(--pipal-foreground); font-weight:600; }
  .effort { white-space:nowrap; font-weight:400; }
  .effort::before { content:'·'; margin-inline-end:7px; }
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
  .review { display:grid; gap:.6rem; overflow-wrap:anywhere; }
  .review p { color:var(--muted); }
  .review > div { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:.5rem; margin-top:.25rem; }
  .review button { min-height:var(--composer-control); }
  .review h2, .panel-heading h2 { font-size:.8125rem; line-height:1.5; font-weight:700; }
  .panel-heading p { margin-top:2px; font-size:.72rem; line-height:1.45; color:var(--muted); }
  .panel-heading button {
    flex:none; display:grid; place-items:center; width:var(--composer-control); height:var(--composer-control); padding:0;
    border:1px solid var(--control-border); background:var(--surface); color:var(--muted);
  }
  .runtime-panel label { display:grid; gap:3px; }
  .runtime-panel label + label { margin-top:9px; }
  .runtime-panel label > span:first-child { font-size:.7rem; font-weight:650; color:var(--muted); }
  .runtime-panel select, .runtime-panel input {
    display:block; width:100%; min-height:max(34px,var(--composer-control)); padding:6px 11px;
    font:400 .78rem/1.4 var(--pipal-font); color:var(--pipal-foreground); cursor:pointer;
    background:color-mix(in srgb,var(--pipal-foreground) 4%,var(--pipal-background));
    border:1px solid var(--control-border); border-radius:var(--radius-sm);
  }
  .runtime-panel input { cursor:text; }
  .project-hint { margin:3px 0 9px; color:var(--muted); font-size:.72rem; }
  .runtime-panel select:hover:enabled { border-color:var(--muted); }
  .runtime-panel select:disabled { color:var(--muted); cursor:default; }
  @container (max-width:40rem) { .effort span { display:none; } }
  @container (max-width:32rem) { .effort, .secondary { display:none; } }
  @media (max-width:760px) {
    .runtime-chip { gap:5px; padding-inline:5px; }
    .runtime-panel {
      inset:auto .5rem max(.5rem, env(safe-area-inset-bottom)); width:auto; margin:0; max-height:calc(100dvh - 1.5rem);
    }
    .runtime-panel select, .runtime-panel input { font-size:1rem; }
  }
</style>
