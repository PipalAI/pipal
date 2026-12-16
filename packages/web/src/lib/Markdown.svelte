<script module lang="ts">
  import DOMPurify from 'dompurify';
  import { Marked, type Token, type Tokens } from 'marked';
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

  function createToolbar() {
    const bar = document.createElement('div');
    bar.className = 'code-bar';
    const language = document.createElement('span');
    const wrap = document.createElement('button');
    wrap.type = 'button';
    wrap.textContent = 'Wrap';
    wrap.setAttribute('aria-label', 'Wrap long lines');
    let wrapped = false;
    try { wrapped = localStorage.getItem(wrapPreference) === 'true'; } catch { /* Storage is optional. */ }
    wrap.setAttribute('aria-pressed', String(wrapped));
    wrap.onclick = () => {
      wrapped = !wrapped;
      wrap.setAttribute('aria-pressed', String(wrapped));
      try { localStorage.setItem(wrapPreference, String(wrapped)); } catch { /* Keep the per-block choice. */ }
    };

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'Copy code';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(bar.nextElementSibling?.textContent ?? '');
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Copy unavailable';
      }
    };
    bar.append(language, wrap, copy);
    return bar;
  }
  function renderMarkdown(html: string, bars: Iterator<Element, undefined>) {
    const content = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: ['p','em','strong','del','a','ul','ol','li','h1','h2','h3','h4','h5','h6','pre','code','br','hr','blockquote','table','tr','th','td','thead','tbody'],
      ALLOWED_ATTR: ['href','title'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
      ADD_ATTR: (name, tag) => (tag === 'code' && name === 'class') || ((tag === 'th' || tag === 'td') && name === 'align'),
      RETURN_DOM_FRAGMENT: true
    });
    for (const link of content.querySelectorAll('a[href]')) {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }
    // Read Marked's fence language, then discard every content-supplied class before mounting.
    const languages = new Map<Element, string>();
    for (const code of content.querySelectorAll('code[class]')) {
      const name = /^language-([\w.+#-]{1,40})$/.exec(code.className)?.[1]?.toLowerCase();
      if (name && code.parentElement?.tagName === 'PRE') {
        languages.set(code.parentElement, languageNames.get(name) ?? name);
        if (name === 'diff') highlightDiff(code);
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
  let { text }: { text: string } = $props();
  let root: HTMLDivElement;
  let renderedText: string | undefined;
  let settledLength = 0;
  let settledEnd: ChildNode | null = null;
  let openBars: Element[] = [];
  let requiresFullRender = false;

  $effect(() => {
    // SSE snapshots replace message objects even when only the live reply changed.
    if (text === renderedText) return;
    const previous = renderedText;
    const append = previous !== undefined && text.startsWith(previous);
    renderedText = text;

    // Marked normalizes carriage returns, so its raw offsets would no longer match.
    const source = append ? text.slice(settledLength) : text;
    requiresFullRender = (append && requiresFullRender) || source.includes('\r');
    const tokens = requiresFullRender ? undefined : parser.lexer(source);
    // Definitions and raw HTML can change output outside the newly lexed blocks.
    if (tokens) requiresFullRender = needsFullRender(source, tokens);

    const incremental = append && tokens !== undefined && !requiresFullRender;
    const retainedEnd = incremental ? settledEnd : null;
    const bars = (incremental ? openBars : root.querySelectorAll('.code-bar')).values();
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
    background: var(--sidebar);
    color: var(--muted);
    font: .72rem var(--pipal-font-mono);
  }
  .markdown :global(.code-bar:first-child) { margin-top: 0; }
  .markdown :global(.code-bar span) { margin-inline-end: auto; font-weight: 600; }
  .markdown :global(.code-bar button) {
    min-height: 24px;
    padding: .2rem .4rem;
    border: 0;
    background: transparent;
  }
  @media (pointer:coarse), (max-width:760px) {
    .markdown :global(.code-bar button) { min-width:44px; min-height:44px; }
  }
  .markdown :global(.code-bar button[aria-pressed="true"]) { background: var(--tint); color: var(--pipal-accent); }
  .markdown :global(.code-bar + pre) { margin-top: 0; border-top: 0; border-radius: 0 0 var(--radius) var(--radius); }
  .markdown :global(.code-bar:has([aria-pressed="true"]) + pre) { white-space: pre-wrap; overflow-wrap: anywhere; }
  .markdown :global(.diff-added) { color: light-dark(#186535, #9de5b0); }
  .markdown :global(.diff-removed) { color: light-dark(#a32a37, #f3a4ab); }
  .markdown :global(.diff-hunk) { color: light-dark(#145e8c, #9ac8f8); }
  .markdown :global(.diff-meta) { color: var(--muted); }
</style>
