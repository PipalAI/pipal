<script lang="ts">
  import Icon from '../../lib/Icon.svelte';
  import { appearance, currentPalette } from '../../lib/appearance';
  import type { UiContext } from '../../lib/ui-extensions';
  import { fonts, preferences, shadePalette, sizes } from './appearance/preferences';

  let { context }: { context: UiContext } = $props();
  // Braille blanks keep the two layers aligned in the fallback font.
  // The three leaves follow the Pipal website's peepal illustration.
  const treeWood = `             ⢀⡇
             ⢠⢳
            ⣴⣿⢸⣧⡀
           ⣼⢧⡃⢋⡼⣧
           ⢿⣦⡃⣋⣴⣿
           ⠈⠛⢳⡟⠟⠁⡴
          ⢀  ⢸⣇⣠⡞⠁
          ⢹⡆ ⢸⡟⠉
           ⠳⣦⣼⡇
             ⢹⡇
             ⢸⡇
            ⢀⣸⣧⡀
        ⢀⣠⣴⣾⠛⣻⡟⣿⠿⢶⣄⡀
  ⠐⠒⣤⣠⣤⡶⡿⠉⢠⠇ ⣿⠁⣿  ⠹⡿⢦⣤⣤⣤⣀⣤⠤
⣀⣠⡶⠟⠛⠉ ⣰⠃⡠⡼⢀⠎⣿ ⣿   ⢳⠤⣈⠛⢭⡉⠙⠛⠶
⠉⠉ ⢀⣠⡴⡞⠁⠘⣰⠃ ⢀⡟ ⢻⢦  ⠈⣧⠈⠁ ⠉⠓⠂
  ⢰⠋⠥⠞⠁⣠⠞⡇  ⣸⢧ ⠘⡇⠧  ⢿⠳⣄⣀⣀
      ⢰⠃⡰⠃ ⢀⡟⠸⠄ ⡷   ⠈⠃⠈⠉⠛⠦
           ⠸⠇   ⠃`.replaceAll(' ', '\u2800');
  const treeLeaves = `                    ⢀⣠⣤⣾
     ⣄⣀           ⢀⣴⠟⠝⣽⡿
     ⣿⡙⡟⣶⣄       ⢠⢏⠣⠡⣚⢵⠇
     ⣷⣍⡊⢡⢿⣧      ⡾⠘⢐⣛⢵⠞
     ⢹⣭⣛⡃⢸⢸⡇     ⢃⣚⣩⠴⠋
      ⢻⣝⣛⠃⢸⡿     ⠉⠉
       ⠙⠿⣿⡇⠇`.replaceAll(' ', '\u2800');
  let theme = $derived(currentPalette($appearance)?.name);
  let accent = $derived($shadePalette ? $preferences.accent : 'theme');
  let accentHex = $state('');
  $effect(() => {
    // Both stores apply their CSS variables before Svelte flushes this effect.
    void $appearance;
    void $preferences.accent;
    const color = getComputedStyle(document.documentElement).getPropertyValue('--pipal-accent').trim();
    accentHex = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color) ? color : '';
  });
  let level = $derived(context.thinkingLevel);
  let thinking = $derived(level === 'xhigh' ? 'extra high' : (level || 'auto').toLowerCase());
  let model = $derived(context.modelInfo);
  let host = $derived(context.hostExtensions);
  const featuresId = $props.id();

  const interfaceFeatures = new Map([
    ['prompt-starters', 'Prompt starters'],
    ['shade', 'Shade themes and welcome screen']
  ]);
  const serverFeatures = new Map([
    ['pipal.delegate', 'Run delegated tasks in parallel'],
    ['pipal.routines', 'Schedule and manage routines'],
    ['pipal.system-diagnostics', 'Inspect system health and services'],
    ['pipal.clock', 'Read the current time'],
    ['codemode', 'Combine tool calls in Code Mode'],
    ['pipal.web-artifacts', 'Publish web previews'],
    ['pipal.web-search', 'Search the web via the model provider'],
    ['pipal.public-web', 'Read public URLs and search the web'],
    ['shade', 'Store notes'],
    ['pipal.coding', 'Edit and publish project files'],
    ['pipal.bash', 'Run Bash and local background jobs'],
    ['pipal.project-read', 'Read and search project files'],
    ['pipal.workspace', 'Browse workspace files']
  ]);

  function featureLabel(id: string, labels: ReadonlyMap<string, string>) {
    if (labels === serverFeatures && id.startsWith('mcp.')) return 'Use ' + id.slice(4) + ' MCP tools';
    const words = id.replace(/[._/-]+/g, ' ').trim() || id;
    return labels.get(id) ?? words.charAt(0).toUpperCase() + words.slice(1);
  }
</script>

{#snippet inventory(names: readonly string[] | undefined, labels: ReadonlyMap<string, string>)}
  {#if !names}
    <span class="muted">Couldn’t load list</span>
  {:else if names.length}
    <ul class="names">
      {#each names as name (name)}<li title={name}>{featureLabel(name, labels)}</li>{/each}
    </ul>
  {:else}
    <span class="muted">None</span>
  {/if}
{/snippet}

{#snippet key(label: string)}
  <dt><span class="branch" aria-hidden="true"></span>{label}</dt>
{/snippet}

{#if $preferences.home === 'on'}
  <section class="shade-home" aria-label="New chat">
    <div class="readout">
      <div class="peepal" aria-hidden="true"><span class="wood">{treeWood}</span><span class="leaves">{treeLeaves}</span></div>
      <div class="status">
        <section class="runtime">
          <h2>runtime</h2>
          <dl>
            {#if model}
              <div class="row">{@render key('provider')}<dd>{model.provider === 'faux' ? 'local' : model.provider}</dd></div>
            {/if}
            <div class="row">
              {@render key('model')}
              <dd>{model?.name ?? context.model}
                {#if model?.reasoning && model.thinkingLevels.length}
                  <span class="muted" title="Thinking level">· {thinking}</span>
                {/if}
              </dd>
            </div>
          </dl>
        </section>
        <section class="workspace">
          <h2>workspace
            {#if $shadePalette}
              <span class="palette" aria-hidden="true">{#each ['fg', 'cyan', 'magenta', 'blue', 'yellow', 'green', 'red', 'accent'] as color}<i style:background={'var(--palette-' + color + ')'}></i>{/each}</span>
            {/if}
          </h2>
          <dl>
            <div class="row">
              {@render key('theme')}
              <dd>{theme} <span class="muted">· {$appearance.scheme}</span></dd>
            </div>
            <div class="row">
              {@render key('accent')}
              <dd>
                <i class="swatch" aria-hidden="true"></i>{accent === 'theme' ? 'Theme default' : accent}
                {#if accentHex}<span class="muted">{accentHex}</span>{/if}
              </dd>
            </div>
            {#if $preferences.uiFont === $preferences.chatFont}
              <div class="row">{@render key('font')}<dd>{fonts[$preferences.uiFont]}</dd></div>
            {:else}
              <div class="row">{@render key('ui font')}<dd>{fonts[$preferences.uiFont]}</dd></div>
              <div class="row">{@render key('chat font')}<dd>{fonts[$preferences.chatFont]}</dd></div>
            {/if}
            <div class="row">{@render key('layout')}<dd>{sizes[$preferences.size]} <span class="muted">· {$appearance.corners}</span></dd></div>
            <div class="row">
              {@render key('features')}
              <dd>
                <button class="features" aria-label="Enabled features" aria-haspopup="dialog" popovertarget={featuresId}>
                  {context.uiExtensions?.length ?? '—'} interface <span class="muted">·</span>
                  {host?.length ?? '—'} server
                  <Icon name="chevron"/>
                </button>
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
    <div id={featuresId} popover="auto" role="dialog" aria-label="Enabled features" class="inventory"
      ontoggle={event => { if (event.newState === 'open') void context.refreshHostExtensions?.(); }}>
      <header>
        <h2>Enabled features</h2>
        <button aria-label="Close features" popovertarget={featuresId} popovertargetaction="hide"><Icon name="close"/></button>
      </header>
      <section class="runtime">
        <h3>Chat interface</h3>
        {@render inventory(context.uiExtensions, interfaceFeatures)}
      </section>
      <section class="workspace">
        <h3>Pipal server</h3>
        {@render inventory(host, serverFeatures)}
      </section>
      {#if host?.length}
        <p>
          Tool access depends on enabled extensions and the workspace.
          {#if host.includes('pipal.routines')}
            Routines stay in their original workspace when you switch.
            {#if host.includes('pipal.system-diagnostics')}On supported hosts, service changes can trigger routines.{/if}
          {/if}
          {#if host.some(id => id.startsWith('mcp.'))}Pipal may load MCP tools on demand.{/if}
        </p>
      {/if}
    </div>
    <h1><span class="caret" aria-hidden="true">❯</span> What are we working on?<span class="cursor" aria-hidden="true"></span></h1>
  </section>
{/if}

<style>
  :global([data-pipal-region="welcome"]:has(.shade-home) > [data-pipal-region="welcome-title"]) { display:none; }

  .shade-home {
    --ink:var(--shade-accent-ink,var(--pipal-accent));
    container-type:inline-size;
    min-width:0;
    padding-block:.5rem;
    color:var(--pipal-foreground);
    font-family:var(--pipal-font-mono,monospace);
  }
  .readout {
    display:grid;
    grid-template-columns:auto minmax(0,48ch);
    align-items:center;
    justify-content:center;
    gap:clamp(1.5rem,4cqi,2.5rem);
    font-size:var(--shade-ui,.8125rem);
    line-height:1.6;
  }
  .peepal {
    --wood:color-mix(in oklab,var(--palette-green) 45%,var(--pipal-foreground));
    display:grid;
    justify-self:center;
    white-space:pre;
    direction:ltr;
    user-select:none;
    font:clamp(.6rem,1.75cqi,.72rem)/1.04 monospace;
    color:var(--wood);
    -webkit-text-stroke:.012em;
  }
  .peepal span { grid-area:1/1; }
  .wood { mask-image:linear-gradient(#000 65%,rgb(0 0 0 / 70%)); }
  .leaves { color:color-mix(in oklab,var(--palette-green) 70%,var(--wood)); }
  .status { display:grid; gap:1.1em; min-width:0; }
  .runtime { --tone:var(--palette-green); }
  .workspace { --tone:var(--palette-blue); }
  .shade-home section {
    min-width:0;
    --heading-ink:light-dark(oklch(from var(--tone) min(l, .45) c h), oklch(from var(--tone) max(l, .75) c h));
  }
  .status h2, .inventory h3 {
    display:flex;
    align-items:center;
    gap:1ch;
    margin:0 0 .25em;
    color:var(--heading-ink);
    font:inherit;
    font-weight:600;
  }
  .status h2::after, .inventory h3::after {
    content:"";
    flex:1;
    border-top:1px solid var(--line);
  }
  dl, dd { margin:0; }
  .row { display:grid; grid-template-columns:13ch minmax(0,1fr); }
  dt {
    white-space:nowrap;
    color:var(--shade-subtle,var(--muted));
  }
  .branch { white-space:pre; color:var(--heading-ink); }
  .branch::before { content:"├─ "; }
  .row:last-child .branch::before { content:"└─ "; }
  dd { min-width:0; overflow-wrap:anywhere; }
  .muted, .inventory p { color:var(--shade-subtle,var(--muted)); }
  .palette { display:flex; gap:.28em; order:1; }
  .palette i, .swatch { display:inline-block; width:.64em; height:.64em; border-radius:50%; }
  .swatch { margin-inline-end:.55ch; background:var(--pipal-accent); }
  .features {
    display:inline-flex;
    align-items:center;
    gap:.65ch;
    border:0;
    padding:0;
    background:transparent;
    font:inherit;
    text-align:start;
  }
  .features :global(svg) { color:var(--heading-ink); flex:none; }
  @media (pointer:coarse) {
    .features { min-height:44px; margin-block:calc(.8em - 22px); }
    .features:hover:not(:disabled) { background:transparent; }
  }
  @media (hover:hover) { .features:hover { color:var(--heading-ink); } }
  .inventory {
    width:min(32rem,100vw - 2rem);
    max-height:85dvh;
    overscroll-behavior:contain;
    padding:0 1.15rem 1rem;
    border:1px solid var(--control-border);
    border-radius:var(--radius);
    background:var(--pipal-background);
    color:var(--pipal-foreground);
    font-size:var(--shade-ui);
    line-height:1.6;
    overflow-wrap:anywhere;
  }
  .inventory::backdrop { background:var(--overlay); }
  .inventory header {
    position:sticky;
    top:0;
    display:flex;
    justify-content:space-between;
    align-items:center;
    padding-block:.75rem .5rem;
    background:inherit;
  }
  .inventory header button { display:grid; place-items:center; width:var(--shade-control); height:var(--shade-control); padding:0; }
  .inventory h2 { font-size:var(--shade-text); }
  .inventory section + section { margin-top:.85rem; }
  .inventory p { margin-top:1rem; font-size:var(--shade-meta); }
  .names { margin:0; padding:0; list-style:none; }
  .names li { padding:.1em 0 .1em 2ch; }
  .names li::before { content:"›"; display:inline-block; width:2ch; margin-left:-2ch; color:var(--heading-ink); }
  h1 {
    margin:clamp(1rem,3vh,1.8rem) 0 0;
    text-align:center;
    font-family:var(--pipal-font);
    font-size:clamp(1rem,3cqi,1.25rem);
    font-weight:600;
    line-height:1.4;
    letter-spacing:0;
    text-wrap:balance;
  }
  .caret { color:var(--ink); }
  .cursor {
    display:inline-block;
    width:.54em;
    height:1em;
    margin-inline-start:.23ch;
    vertical-align:-.12em;
    background:var(--ink);
  }
  @media (prefers-reduced-motion:no-preference) {
    .cursor { animation:blink 1.15s step-end 3; }
    @keyframes blink { 50% { opacity:0; } }
  }
  @container (max-width:35rem) {
    .readout { grid-template-columns:minmax(0,48ch); row-gap:1rem; }
    .peepal { font-size:.4rem; }
    @media (max-height:46rem) {
      .peepal { display:none; }
    }
  }
</style>
