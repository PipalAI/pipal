<script lang="ts">
  import { tick } from 'svelte';
  import Icon from './Icon.svelte';
  import { appearance, applyAppearance, palettes, selectPalette } from './appearance';
  import ExtensionSlot from './ExtensionSlot.svelte';
  import type { UiSlotEntry } from './load-ui-extensions';
  import type { UiContext } from './ui-extensions';

  let { extensions, context }: { extensions: UiSlotEntry[]; context: UiContext } = $props();

  const labels = { system:'System', light:'Light', dark:'Dark', sharp:'Sharp', rounded:'Rounded' };
  const id = $props.id();
  let trigger: HTMLButtonElement;
  let panel: HTMLDivElement;
  let visible = $state(false);
  const modes = ['system', 'light', 'dark'] as const;
  const tones = ['dark', 'light'] as const;
  const corners = ['sharp', 'rounded'] as const;

  export async function open() {
    if (!panel.matches(':popover-open')) {
      trigger.focus({ preventScroll:true });
      trigger.click();
      await tick();
    }
    panel.querySelector<HTMLInputElement>('.modes input:checked')?.focus({ preventScroll:true });
  }
</script>

<button bind:this={trigger} type="button" class="appearance-trigger" title="Appearance" aria-label="Appearance" aria-haspopup="dialog" popovertarget={id}>
  <Icon name="palette" />
</button>
<div bind:this={panel} class="appearance-panel" role="dialog" aria-labelledby={id + '-title'} id={id} popover="auto"
  onbeforetoggle={event => { visible = event.newState === 'open'; }}>
  {#if visible}
    <div class="title-row">
      <h2 id={id + '-title'}>Appearance</h2>
      <button class="close" aria-label="Close appearance" popovertarget={id} popovertargetaction="hide"><Icon name="close" /></button>
    </div>

    <fieldset class="modes">
      <legend class="visually-hidden">Color mode</legend>
      <div class="choices">
        {#each modes as mode}
          <label class="choice">
            <input type="radio" name={id + '-mode'} checked={$appearance.mode === mode} onchange={() => applyAppearance({mode})} />
            <Icon name={mode} /><span>{labels[mode]}</span>
          </label>
        {/each}
      </div>
    </fieldset>
  {/if}
  <!-- Extensions can apply saved preferences before the picker opens. -->
  <ExtensionSlot {extensions} {context} />

  {#if visible}
    {#each tones.filter(tone => palettes[tone].length > 1) as tone}
      <fieldset>
        <legend>{labels[tone]} theme{#if $appearance.scheme === tone}<span class="active-scheme" aria-hidden="true">in use</span>{/if}</legend>
        <div class="swatches">
          {#each palettes[tone] as {id: key, name} (key)}
            <label class="swatch">
              <input type="radio" name={id + '-' + tone} checked={$appearance[`${tone}Theme` as const] === key}
                onclick={() => selectPalette(tone, key)} />
              <span class="sample" data-palette={key} data-scheme={tone} aria-hidden="true">
                <svg viewBox="0 0 56 24" width="56" height="24" fill="none">
                  <path d="M1 4h5 M9 4h25" stroke="var(--palette-fg)"/>
                  <path d="M5 12h12 M20 12h8 M31 12h10" stroke="var(--palette-gold)"/>
                  <path d="M5 20h20 M36 4h9" stroke="var(--palette-accent)"/>
                </svg>
              </span>
              <span class="swatch-name">{name}</span>
            </label>
          {/each}
        </div>
      </fieldset>
    {/each}

    <fieldset>
      <legend>Corners</legend>
      <div class="choices">
        {#each corners as shape}
          <label class="choice">
            <input type="radio" name={id + '-corners'} checked={$appearance.corners === shape} onchange={() => applyAppearance({corners:shape})} />
            <i class={['corner-glyph', { rounded: shape === 'rounded' }]} aria-hidden="true"></i><span>{labels[shape]}</span>
          </label>
        {/each}
      </div>
    </fieldset>
  {/if}
</div>

<style>
  .appearance-trigger,.close {
    flex:none; display:grid; place-items:center; width:32px; height:32px; padding:0;
    border:1px solid transparent; color:var(--muted); background:transparent;
  }
  .appearance-trigger { anchor-name:--pipal-appearance; }
  .appearance-trigger:has(+ .appearance-panel:popover-open),.close { border-color:var(--control-border); background:var(--surface); color:var(--pipal-foreground); }
  .appearance-panel {
    inset:56px 16px auto auto; margin:0;
    width:min(21rem, calc(100vw - 1rem)); max-height:calc(100dvh - 80px); overscroll-behavior:contain;
    padding:14px; border:1px solid var(--control-border); border-radius:var(--radius);
    background:var(--pipal-background); color:var(--pipal-foreground); font:500 .75rem/1.35 var(--pipal-font);
  }
  @supports (top:anchor(bottom)) {
    .appearance-panel { position-anchor:--pipal-appearance; inset:calc(anchor(bottom) + 8px) anchor(right) auto auto; }
  }
  .title-row { display:flex; align-items:center; justify-content:space-between; margin:0 0 11px; }
  h2 { font-size:.85rem; font-weight:700; }
  .close { width:28px; height:28px; }
  fieldset { min-width:0; padding:0; border:0; margin:0; }
  fieldset:not(:first-of-type) { margin-top:15px; }
  legend:not(.visually-hidden) { padding:0; margin-bottom:6px; color:var(--muted); font-size:.72rem; font-weight:700; }
  .active-scheme { font-weight:500; font-size:.63rem; padding:1px 5px; margin-left:.5rem; color:var(--pipal-accent); background:var(--tint); border-radius:var(--radius-sm); }
  .choices, .swatches { display:grid; gap:6px; }
  .choices { grid-auto-columns:minmax(0,1fr); grid-auto-flow:column; }
  .swatches { grid-template-columns:repeat(3,minmax(0,1fr)); }
  label { position:relative; display:flex; border-radius:var(--radius-sm); color:var(--muted); cursor:pointer; user-select:none; }
  input { position:absolute; inset:0; margin:0; width:100%; height:100%; opacity:0; cursor:pointer; }
  label:has(:focus-visible) { outline:2px solid var(--pipal-accent); outline-offset:2px; }
  .choice {
    align-items:center; justify-content:center; gap:.4rem; min-height:34px; border:1px solid var(--control-border);
  }
  label:hover { background:var(--surface); color:var(--pipal-foreground); }
  .choice:has(:checked) { color:var(--pipal-accent); border-color:var(--pipal-accent); background:var(--tint); font-weight:650; }
  .modes .choice { flex-direction:column; gap:3px; padding:6px 0; }
  .swatch { flex-direction:column; }
  .sample {
    background:var(--palette-bg);
    display:grid; place-items:center; min-height:35px; padding:4px; border:1px solid var(--control-border); border-radius:var(--radius-sm);
  }
  .sample svg { max-width:100%; stroke-width:3; }
  .swatch:has(:checked) .sample { outline:2px solid var(--pipal-accent); outline-offset:1px; }
  .swatch:has(:checked) .swatch-name { color:var(--pipal-foreground); font-weight:650; }
  .swatch-name { line-height:1.3; padding:6px 0 1px; text-align:center; font-size:.65rem; }
  .corner-glyph { width:9px; height:9px; border:solid currentColor; border-width:2px 0 0 2px; }
  .corner-glyph.rounded { border-top-left-radius:6px; }
  @media (max-width:760px) {
    .appearance-panel { inset:auto .5rem max(.5rem,env(safe-area-inset-bottom)); width:auto; max-height:calc(100dvh - 1.5rem); }
    .appearance-trigger,.close,.choice { min-width:40px; min-height:40px; }
    .modes .choice { min-height:46px; }
  }
</style>
