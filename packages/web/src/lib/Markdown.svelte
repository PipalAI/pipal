<script module lang="ts">
  import DOMPurify from 'dompurify';
  import { Marked, type MarkedToken, type Token, type Tokens } from 'marked';
  import { paths } from './Icon.svelte';
  const parser = new Marked({ renderer: {
    checkbox: ({ checked }) => checked ? '☑ ' : '☐ ',
    image(token) {
      return this.link({ ...token, type: 'link', tokens: token.tokens?.length ? token.tokens
        : [{ type: 'text', raw: token.href, text: token.href }] });
    }
  } });
  const languageNames = new Map(Object.entries({
    js: 'javascript', ts: 'typescript', py: 'python', sh: 'shell', rb: 'ruby',
    md: 'markdown', yml: 'yaml', txt: 'text', plaintext: 'text'
  }));
  const wrapPreference = 'pipal.codeWrap';

  function highlightDiff(code: Element) {
    const lines = (code.textContent ?? '').split('\n');
    const fragment = document.createDocumentFragment();
    let inHunk = false;
    for (const [index, line] of lines.entries()) {
      if (index) fragment.append('\n');
      let className = '';
      if (line.startsWith('diff ')) {
        inHunk = false;
        className = 'diff-meta';
      } else if (line.startsWith('@@')) {
        inHunk = true;
        className = 'diff-hunk';
      } else if (!inHunk && /^(?:index |(?:---|\+\+\+)[ \t])/.test(line)) {
        className = 'diff-meta';
      } else if (line.startsWith('+')) {
        className = 'diff-added';
      } else if (line.startsWith('-')) {
        className = 'diff-removed';
      }

      if (className) {
        const span = document.createElement('span');
        span.className = className;
        span.textContent = line;
        fragment.append(span);
      } else {
        fragment.append(line);
      }
    }
    code.replaceChildren(fragment);
  }

  // Highlight comments in command examples and configuration without parsing
  // the code as HTML. Keep quoted hashes, escapes and URL fragments literal.
  function highlightComments(code: Element) {
    const source = code.textContent ?? '';
    if (!source.includes('#') || code.childElementCount) return;
    const fragment = document.createDocumentFragment();
    let start = 0;
    let quote = '';
    for (let i = 0; i < source.length; i++) {
      const char = source[i];
      if (char === '\\' && quote !== "'") { i++; continue; }
      if (quote) {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
      if (char !== '#' || (i && !/\s/.test(source[i - 1]))) continue;
      const newline = source.indexOf('\n', i);
      const end = newline === -1 ? source.length : newline;
      const comment = document.createElement('span');
      comment.className = 'code-comment';
      comment.textContent = source.slice(i, end);
      fragment.append(source.slice(start, i), comment);
      start = end;
      i = end;
    }
    if (start) code.replaceChildren(fragment, source.slice(start));
  }

  function highlighter(language: string) {
    if (language === 'diff') return highlightDiff;
    if (['bash', 'shell', 'zsh', 'yaml', 'toml'].includes(language)) return highlightComments;
  }

  function codeButton(icon: 'wrap' | 'copy', label: string) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', paths[icon]);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.append(path);
    button.append(svg);
    return button;
  }

  // A detached label would keep the entire previous chat alive until the timer fires.
  function resetCopyLabel(ref: WeakRef<HTMLElement>) {
    const label = ref.deref();
    if (label) label.textContent = 'Copy';
  }

  function createToolbar() {
    const bar = document.createElement('div');
    bar.className = 'code-bar';
    const language = document.createElement('span');
    const wrap = codeButton('wrap', 'Wrap long lines');
    let wrapped = false;
    try { wrapped = localStorage.getItem(wrapPreference) === 'true'; } catch { /* Storage is optional. */ }
    wrap.setAttribute('aria-pressed', String(wrapped));
    wrap.onclick = () => {
      wrapped = !wrapped;
      wrap.setAttribute('aria-pressed', String(wrapped));
      try { localStorage.setItem(wrapPreference, String(wrapped)); } catch { /* Keep the per-block choice. */ }
    };

    const copy = codeButton('copy', 'Copy code');
    const label = document.createElement('span');
    label.setAttribute('aria-live', 'polite');
    label.textContent = 'Copy';
    copy.append(label);
    let reset: number;
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(bar.nextElementSibling?.textContent ?? '');
        label.textContent = 'Copied';
      } catch {
        label.textContent = 'Copy unavailable';
      }
      clearTimeout(reset);
      reset = window.setTimeout(resetCopyLabel, 2200, new WeakRef(label));
    };
    bar.append(language, wrap, copy);
    return bar;
  }
  function renderMarkdown(html: string, bars: Iterator<Element, undefined>) {
    const content = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: ['p','em','strong','del','sub','sup','a','ul','ol','li','h1','h2','h3','h4','h5','h6','pre','code','br','hr','blockquote','table','tr','th','td','thead','tbody'],
      ALLOWED_ATTR: ['href','title'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
      ADD_ATTR: (name, tag) => (tag === 'code' && name === 'class') || (tag === 'ol' && name === 'start')
        || ((tag === 'th' || tag === 'td') && name === 'align'),
      RETURN_DOM_FRAGMENT: true
    }) ?? document.createDocumentFragment();
    for (const link of content.querySelectorAll('a[href]')) {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }
    for (const table of content.querySelectorAll('table')) {
      const scroll = document.createElement('div');
      scroll.className = 'table-scroll';
      table.before(scroll);
      scroll.append(table);
    }
    // Highlighting and Copy code both read textContent, which skips line breaks.
    for (const br of content.querySelectorAll('pre br')) br.replaceWith('\n');
    // Read Marked's fence language, then discard every content-supplied class before mounting.
    const languages = new Map<Element, string>();
    for (const code of content.querySelectorAll('code[class]')) {
      const name = /^language-([\w.+#-]{1,40})$/.exec(code.className)?.[1]?.toLowerCase();
      if (name && code.parentElement?.tagName === 'PRE') {
        const language = languageNames.get(name) ?? name;
        languages.set(code.parentElement, language);
        highlighter(language)?.(code);
      }
      code.removeAttribute('class');
    }

    for (const pre of content.querySelectorAll('pre')) {
      const bar = bars.next().value ?? createToolbar();
      bar.firstElementChild!.textContent = languages.get(pre) ?? 'text';
      pre.before(bar);
    }
    return content;
  }

  function updateCode(pre: Element, text: string) {
    const node = pre.firstElementChild?.firstChild;
    if (!(node instanceof Text) || node.nextSibling || node.length < 2 || !text || text.includes('\0')) return false;
    // A split closing fence can shorten the code. Keep the shared prefix,
    // including Marked's final newline when it becomes part of the source.
    const end = Math.min(node.length - 1, text.length);
    if (text.slice(0, end) !== node.data.slice(0, end)) return false;
    const rest = text.slice(end) + (text.endsWith('\n') ? '' : '\n');
    const keep = rest[0] === node.data[end] ? 1 : 0;
    node.replaceData(end + keep, node.length - end - keep, rest.slice(keep));
    return true;
  }

  function updateRows(block: Element, token: Tokens.List | Tokens.Table) {
    const list = token.type === 'list';
    const parent = list ? block : block.querySelector('tbody');
    if (!parent) return;
    // A table row can still grow. An unfinished list marker can also turn
    // back into a continuation of the preceding item.
    const keep = parent.childElementCount - (list ? 2 : 1);
    if (keep < 1 || (list ? token.items : token.rows).length <= keep) return;
    const slice = list ? { ...token, items: token.items.slice(keep) } : { ...token, rows: token.rows.slice(keep) };
    const fresh = renderMarkdown(parser.parser([slice]), [].values());
    const rows = list ? fresh.firstElementChild : fresh.querySelector('tbody');
    if (!rows) return;
    const bars = Array.from(fresh.querySelectorAll('.code-bar'));
    const first = parent.children[keep];
    while (parent.lastChild !== first) parent.lastChild!.remove();
    first.remove();
    if (rows.firstChild instanceof Text) rows.firstChild.remove(); // Opening newline of a list.
    while (rows.firstChild) parent.append(rows.firstChild);
    return bars;
  }

  function needsFullRender(source: string, tokens: ReturnType<typeof parser.lexer>) {
    if (Object.keys(tokens.links).length) return true;
    if (!source.includes('<')) return false;
    let html = false;
    parser.walkTokens(tokens, token => { if (token.type === 'html') html = true; });
    return html;
  }

  function mayStartDefinition(token: Token): boolean {
    if (token.type === 'code') return false;
    if (token.type === 'blockquote') return (token as Tokens.Blockquote).tokens.some(mayStartDefinition);
    if (token.type === 'list') return (token as Tokens.List).items.some(item => item.tokens.some(mayStartDefinition));
    // A label or title can cross a block boundary before Marked recognizes the
    // definition. Keep that source in the tail. A closed label followed by
    // inline link syntax cannot become a definition.
    return /(?:^|\n) {0,3}\[(?:\\[\s\S]|[^\[\]\\])*(?:\]:|\\?$)/.test(token.raw);
  }

  function settledPrefix(source: string, tokens: Token[]) {
    const lastNewline = source.lastIndexOf('\n');
    let offset = 0;
    let end = 0;
    let count = 0;
    for (const [index, token] of tokens.entries()) {
      if (offset >= lastNewline || !source.startsWith(token.raw, offset)) break;
      // Keep the final non-space block open, even after blank lines. A complete,
      // nonblank line of a later block beyond a blank line confirms the boundary.
      if (token.type !== 'space' && offset >= 2 && source[offset - 1] === '\n') {
        let before = offset - 2;
        while (source[before] === ' ' || source[before] === '\t') before--;
        if (source[before] === '\n' && source.slice(offset, source.indexOf('\n', offset)).trim()) {
          end = offset;
          count = index;
        }
      }
      if (mayStartDefinition(token)) break;
      offset += token.raw.length;
    }
    return { end, count };
  }
</script>

<script lang="ts">
  let { text, streaming = false }: { text: string; streaming?: boolean } = $props();
  let root: HTMLDivElement;
  let renderedText: string | undefined;
  let settledLength = 0;
  let settledEnd: ChildNode | null = null;
  let openBars: Element[] = [];
  let requiresFullRender = false;
  let openBlock: 'table' | 'loose' | 'tight' | 'code' | undefined;

  $effect(() => {
    // SSE snapshots replace message objects even when only the live reply changed.
    if (text === renderedText) return;
    const previous = renderedText;
    const append = previous !== undefined && text.slice(0, previous.length) === previous;
    renderedText = text;

    // Marked normalizes carriage returns, so its raw offsets would no longer match.
    const source = append ? text.slice(settledLength) : text;
    requiresFullRender = (append && requiresFullRender) || source.includes('\r');
    const tokens = requiresFullRender ? undefined : parser.lexer(source);
    // Definitions and raw HTML can change output outside the newly lexed blocks.
    if (tokens) requiresFullRender = needsFullRender(source, tokens);

    // The first snapshot of a running reply may already contain several complete blocks.
    const incremental = (append || (previous === undefined && streaming)) && tokens !== undefined && !requiresFullRender;
    // Re-lex the whole open block. A new delimiter can change its shape,
    // including whether every item in a list needs a paragraph wrapper.
    const token = incremental && tokens.length === 1 ? tokens[0] as MarkedToken : undefined;
    const last = openBlock;
    openBlock = undefined;
    if (token?.type === 'code') {
      openBlock = 'code';
      if (last === 'code' && openBars.length && !highlighter(openBars[0].firstElementChild!.textContent!)
        && updateCode(root.lastElementChild!, token.text)) return;
    } else if (token?.type === 'list' || token?.type === 'table') {
      openBlock = token.type === 'table' ? 'table' : token.loose ? 'loose' : 'tight';
      if (last === openBlock && !openBars.length && root.lastElementChild) {
        const bars = updateRows(root.lastElementChild, token);
        if (bars) { openBars = bars; return; }
      }
    }

    const retainedEnd = incremental ? settledEnd : null;
    // A rewrite can put unrelated code at the same index. Drop its old copy and wrap state.
    const bars = (!append ? [] : incremental ? openBars : root.querySelectorAll('.code-bar')).values();
    const focused = document.activeElement;

    let prefix: DocumentFragment | undefined;
    let tail: DocumentFragment;
    if (incremental) {
      const { end, count } = settledPrefix(source, tokens);
      if (count) prefix = renderMarkdown(parser.parser(tokens.slice(0, count)), bars);
      tail = renderMarkdown(parser.parser(tokens.slice(count)), bars);
      settledLength += end;
    } else {
      tail = renderMarkdown(tokens && source === text ? parser.parser(tokens) : parser.parse(text, { async: false }), bars);
      settledLength = 0;
    }

    openBars = Array.from(tail.querySelectorAll('.code-bar'));
    settledEnd = prefix?.lastChild ?? retainedEnd;
    prefix?.append(tail);
    const content = prefix ?? tail;
    if (retainedEnd) {
      while (root.lastChild !== retainedEnd) root.lastChild!.remove();
      root.append(content);
    } else {
      root.replaceChildren(content);
    }
    if (focused instanceof HTMLButtonElement && root.contains(focused) && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  });
</script>

<div class="markdown" bind:this={root}></div>

<style>
  .markdown :global(.code-bar) {
    display: flex;
    align-items: center;
    gap: .25rem;
    margin-top: .75rem;
    padding: .2rem .45rem .2rem .75rem;
    border: 1px solid var(--line);
    border-radius: var(--radius) var(--radius) 0 0;
    background: color-mix(in srgb, var(--pipal-foreground) 5%, var(--sidebar));
    color: var(--muted);
    font: .72rem var(--pipal-font-mono);
  }
  .markdown :global(.code-bar:first-child) { margin-top: 0; }
  .markdown :global(.code-bar > span) { margin-inline-end:auto; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .markdown :global(.code-bar button) {
    display:inline-flex; align-items:center; justify-content:center; gap:.35rem;
    min-height: 26px;
    padding: .2rem .4rem;
    border: 0;
    background: transparent;
  }
  .markdown :global(.code-bar button:hover) { color:var(--pipal-foreground); background:var(--tint); }
  .markdown :global(.code-bar svg) {
    width:14px; height:14px; flex:none; fill:none; stroke:currentColor;
    stroke-width:1.7; stroke-linecap:round; stroke-linejoin:round;
  }
  @media (pointer:coarse), (max-width:760px) {
    .markdown :global(.code-bar button) { min-width:44px; min-height:44px; }
  }
  .markdown :global(.code-bar button[aria-pressed="true"]) { background: var(--tint); color: var(--pipal-accent); }
  .markdown :global(.code-bar + pre) { margin-top: 0; border-top: 0; border-radius: 0 0 var(--radius) var(--radius); }
  .markdown :global(.code-bar:has([aria-pressed="true"]) + pre) { white-space: pre-wrap; overflow-wrap: anywhere; }
  .markdown :global(.code-comment) {
    color:light-dark(
      color-mix(in srgb, var(--pipal-foreground) 90%, var(--sidebar)),
      color-mix(in srgb, var(--pipal-foreground) 74%, var(--sidebar))
    );
  }
  .markdown :global(.diff-added) { color: light-dark(#186535, #9de5b0); }
  .markdown :global(.diff-removed) { color: light-dark(#a32a37, #f3a4ab); }
  .markdown :global(.diff-hunk) { color: light-dark(#145e8c, #9ac8f8); }
  .markdown :global(.diff-meta) { color: var(--muted); }
</style>
