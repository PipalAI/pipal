import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import type {} from '../../packages/web/test/markdown-fixture.d.ts';

const web = resolve('packages/web');
const fixtureUrl = 'http://markdown.test/';
let script: string;

test.beforeAll(async () => {
  const require = createRequire(resolve(web, 'package.json'));
  const { build } = await import(pathToFileURL(require.resolve('vite')).href);
  const { svelte } = await import(pathToFileURL(require.resolve('@sveltejs/vite-plugin-svelte')).href);
  const [{ output }] = await build({
    root: web, configFile: false, plugins: [svelte()], logLevel: 'error', publicDir: false,
    build: { write: false, lib: { entry: 'test/markdown-fixture.svelte.ts', formats: ['iife'], name: 'MarkdownFixture' } }
  });
  script = output[0].code;
});

test.beforeEach(async ({ page }) => {
  await page.route(fixtureUrl, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }));
  await page.goto(fixtureUrl);
  await page.addScriptTag({ content: script });
});

const cases = {
  lists: '- [x] first\n  - nested\n\n- second\n\n  loose paragraph\n\n1. ordered\n   continuation\n2. next\n\n3. later',
  'setext headings': 'A plain paragraph\nsecond line\n===========\n\nA different heading\n---\n\n----',
  tables: '| Item | Count |\n| :--- | ---: |\n| **One** | 1 |\n| Two | 2 |\n\nNot a header\n| --- | --- |',
  fences: '```diff\n--- a/one\n+++ b/one\n@@ -1 +1 @@\n-old\n+new\n```\n\n~~~js\nconst value = 123;\n~~~\n\n    indented code',
  'adjacent empty fences': '~~~sh\n~~~\n~~~diff\n~~~\nNext line.',
  'shell comments': '```bash\necho "a # literal" # note\n# <em>comment</em>\n```\n\n```yaml\nkey: "#123" # color\n```',
  quotes: '> First paragraph\n>\n> > Nested quote\nlazy continuation\n>\n> - [ ] Item\n\nOutside the quote',
  'forward references': '[Docs][ref] and ![Image][ref]\n\nUnrelated paragraph.\n\n[ref]:\n  https://example.org/docs\n  "Reference title"',
  'backward references': '> [ref]: https://example.org/docs\n\nAn earlier paragraph.\n\n[Docs][ref] and [ref]',
  'CRLF': 'An example\r\n======\r\n\r\n- One\r\n- Two\r\n\r\n```js\r\ncode();\r\n```',
  'raw HTML': '<div><ul><li>One\n\nA paragraph\n\n- Two\n\n</li></ul></div>\n\n<a href="https://example.org">Unclosed link\n\nhttps://example.org/next\n\n</a>',
  'whitespace-only list continuation': '- first\n \n \u00a0\n \n- second\n\nAnother paragraph'
};

for (const [name, markdown] of Object.entries(cases)) {
  test('matches a full render while streaming ' + name, async ({ page }) => {
    const mismatches = await page.evaluate(markdown => {
      const lead = 'An earlier **settled** paragraph.\n\nAnother earlier paragraph.\n\n';
      for (let shift = 0; shift < 64; shift++) {
        const reply = lead + 'x'.repeat(64 + shift) + '\n\n' + markdown + '\n\nClosing paragraph.\n\nThe end.';
        const offsets = Array.from({ length: Math.ceil(reply.length / 64) }, (_, i) => (i + 1) * 64);
        const mismatch = window.markdownFixture.compareStream(reply, offsets);
        if (mismatch) return { shift, ...mismatch };
      }
      return null;
    }, markdown);
    expect(mismatches).toBeNull();
  });
}

for (const [name, chunks] of Object.entries({
  'multiline reference title': ['[r]: / "a\nb\n', '"'],
  'multiline reference label': ['[\\\n\nx\n', ']: /']
})) {
  test('keeps an unfinished ' + name + ' in the open tail', async ({ page }) => {
    const mismatch = await page.evaluate(chunks => {
      let text = '';
      const offsets = chunks.map(chunk => (text += chunk).length);
      return window.markdownFixture.compareStream(text, offsets);
    }, chunks);
    expect(mismatch).toBeNull();
    await expect(page.locator('.markdown')).toBeEmpty();
  });
}

test('preserves one message per line with or without Markdown hard breaks', async ({ page }) => {
  const text = 'Moved **1 card** to In review. Undo\nMoved **12 cards** to June plans. Undo  \nDone';
  expect(await page.evaluate(text => window.markdownFixture.compareStream(text, [
    text.indexOf('\n'), text.indexOf('\n') + 2, text.length
  ]), text)).toBeNull();
  expect(await page.locator('.markdown p').innerText()).toBe('Moved 1 card to In review. Undo\nMoved 12 cards to June plans. Undo\nDone');
});

test('keeps a blank line in a reference title as a paragraph break', async ({ page }) => {
  const mismatch = await page.evaluate(() => {
    const text = '[r]: / "a\n\nb\n"';
    return window.markdownFixture.compareStream(text, [text.length - 1, text.length]);
  });
  expect(mismatch).toBeNull();
  expect(await page.locator('.markdown p').allInnerTexts()).toEqual(['[r]: / "a', 'b\n"']);
});

test('recognizes a multiline definition completed inside a nested quote', async ({ page }) => {
  const mismatch = await page.evaluate(() => {
    const lead = '[Read][r]\n\nAnother paragraph.\n';
    const partial = lead + '\n- > [r]: /docs "a\n  > b\n';
    const complete = partial + '  > "';
    return window.markdownFixture.compareStream(complete, [lead.length, partial.length, complete.length]);
  });
  expect(mismatch).toBeNull();
  await expect(page.locator('.markdown').getByRole('link', { name: 'Read' })).toHaveAttribute('href', '/docs');
});

test('settles paragraphs starting with inline links and code spans', async ({ page }) => {
  const retained = await page.evaluate(() => {
    const { update, full } = window.markdownFixture;
    const root = document.querySelector('.markdown')!;
    const reply = '[Link](/docs)\n\n`[r]: / "a`\n\nAnother paragraph.\n';
    update(reply);
    update(reply + '\nNext paragraph.\n');
    const settled = Array.from(root.children).slice(0, 2);
    const final = reply + '\nNext paragraph.\n\nDone.';
    update(final);
    return settled.every((node, index) => root.children[index] === node) && root.innerHTML === full(final);
  });
  expect(retained).toBe(true);
});

test('rebuilds a rewritten reply and can settle subsequent appends', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { update, full } = window.markdownFixture;
    const root = document.querySelector('.markdown')!;
    update('Original paragraph\n\n');
    update('Original paragraph\n\nMore original text.\n');
    const old = root.firstChild;
    const rewritten = 'Replacement paragraph\n\nNew text.\n';
    update(rewritten);
    const replaced = root.firstChild !== old && root.innerHTML === full(rewritten);
    update(rewritten + '\nThird paragraph.\n');
    const settled = root.firstChild;
    const finished = rewritten + '\nThird paragraph.\n\nDone.';
    update(finished);
    return { replaced, retained: root.firstChild === settled, matches: root.innerHTML === full(finished) };
  });
  expect(result).toEqual({ replaced: true, retained: true, matches: true });
});

test('keeps step numbers, inline notation and line breaks in copied code', async ({ page }) => {
  const result = await page.evaluate(async () => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { copied = text; } } });
    window.markdownFixture.update([
      '1. Set up\n2. Run', '<pre><code>echo one<br>echo two</code></pre>',
      '3. Verify 2<sup>10</sup>\n4. Check H<sub>2</sub>O', '> 0. Start here'
    ].join('\n\n'));
    document.querySelector<HTMLButtonElement>('[aria-label="Copy code"]')!.click();
    return {
      starts: Array.from(document.querySelectorAll('ol'), list => list.start),
      sup: document.querySelector('sup')?.textContent, sub: document.querySelector('sub')?.textContent, copied
    };
  });
  expect(result).toEqual({ starts: [1, 3, 0], sup: '10', sub: '2', copied: 'echo one\necho two' });
});

test('clears code copy feedback when a reply is rewritten', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { update } = window.markdownFixture;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } });
    const copy = () => document.querySelector<HTMLButtonElement>('[aria-label="Copy code"]')!;
    update('~~~js\noriginal()\n~~~');
    copy().click();
    await Promise.resolve();
    const before = copy().textContent;
    update('~~~ts\ncorrected()\n~~~');
    return { before, after: copy().textContent };
  });
  expect(result).toEqual({ before: 'Copied', after: 'Copy' });
});

test('keeps settled DOM and selection and preserves open code controls', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { update } = window.markdownFixture;
    const lead = 'A selectable paragraph.\n\n';
    update(lead);
    const reply = lead + '```diff\n@@ -1 +1 @@\n-old\n+new\n```\n\n```js\nconst value = ';
    update(reply);
    const root = document.querySelector('.markdown')!;
    const [settled, open] = root.querySelectorAll('pre');
    const [settledWrap, openWrap] = root.querySelectorAll<HTMLButtonElement>('button[aria-pressed]');
    openWrap.focus();
    openWrap.click();
    update(reply + '42;');
    const keptFocus = document.activeElement === openWrap;
    const selection = getSelection()!;
    const paragraph = root.querySelector('p')!.firstChild!;
    selection.setBaseAndExtent(paragraph, 2, paragraph, 12);
    update(reply + '42;\n```\n\nAfter the fence.\n');
    const [currentSettled, currentOpen] = root.querySelectorAll('pre');
    const [currentSettledWrap, currentOpenWrap] = root.querySelectorAll('button[aria-pressed]');
    return {
      keptSettled: currentSettled === settled && currentSettledWrap === settledWrap,
      updatedOpen: currentOpen === open && currentOpen.textContent === 'const value = 42;\n',
      keptWrap: currentOpenWrap === openWrap && openWrap.getAttribute('aria-pressed') === 'true'
        && settledWrap.getAttribute('aria-pressed') === 'false',
      keptFocus,
      keptSelection: selection.anchorNode === paragraph && selection.anchorOffset === 2
        && selection.focusNode === paragraph && selection.focusOffset === 12
    };
  });
  expect(result).toEqual({ keptSettled: true, updatedOpen: true, keptWrap: true, keptFocus: true, keptSelection: true });
});

test('keeps a selected code line and its newline while the fence grows and closes', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { update, full } = window.markdownFixture;
    const root = document.querySelector('.markdown')!;
    const first = 'let n = 1;\n';
    update('');
    update('~~~j');
    const prefix = '~~~js\n' + first;
    update(prefix);
    const correctLanguage = root.innerHTML === full(prefix);
    const line = root.querySelector('code')!.firstChild!;
    const selection = getSelection()!;
    selection.setBaseAndExtent(line, 0, line, first.length);
    const next = prefix + 'let m = 2;\n';
    update(next);
    update(next + '~~');
    update(next + '~~~');
    return {
      correctLanguage, same: line === root.querySelector('code')!.firstChild,
      text: selection.toString(), matches: root.innerHTML === full(next + '~~~')
    };
  });
  expect(result).toEqual({ correctLanguage: true, same: true, text: 'let n = 1;\n', matches: true });
});

test('keeps selection and horizontal scroll while highlighted fences grow', async ({ page }) => {
  await page.addStyleTag({ content: 'pre { width: 200px; overflow-x: auto }' });
  const result = await page.evaluate(() => {
    const { update, full } = window.markdownFixture;
    const root = document.querySelector('.markdown')!;
    return ['sh', 'yml', 'diff'].map(lang => {
      const lead = lang === 'diff' ? '~~~sh\n# earlier\n~~~\n' : '';
      update(lead || '~~~' + lang[0]);
      const prefix = lead + '~~~' + lang + '\n' + (lang === 'diff' ? '+' : '#') + 'keep ' + 'x'.repeat(200) + '\n';
      update(prefix);
      const pre = root.querySelector('pre:last-of-type')!;
      pre.scrollLeft = 300;
      const line = pre.querySelector('code span')!.firstChild!;
      const selection = getSelection()!;
      selection.setBaseAndExtent(line, 1, line, 5);
      const next = prefix + '+more # <literal>\n';
      return [next, next + '~~', next + '~~~', next + '~~~\n\nAfter.'].every(text => {
        update(text);
        return pre.isConnected && pre.scrollLeft === 300 && selection.toString() === 'keep'
          && root.innerHTML === full(text);
      });
    });
  });
  expect(result).toEqual([true, true, true]);
});

test('retains completed list items and table rows while appending to the open block', async ({ page }) => {
  const results = await page.evaluate(() => {
    const { update, full } = window.markdownFixture;
    const root = document.querySelector('.markdown')!;
    return [
      ['li', '- Alpha\n- Beta\n- Gamma\n-', 'more text\n- Delta'],
      ['tbody tr', 'Name | Value\n--- | ---\nAlpha | One\nBeta | T', 'wo\nGamma | Three']
    ].flatMap(([selector, start, end]) => ['', 'Intro.\n\n', '~~~js\nx\n~~~\n\n'].map(lead => {
      update('');
      update(lead + start);
      const first = root.querySelector(selector)!;
      const text = first.querySelector('td')?.firstChild ?? first.firstChild!;
      const selection = getSelection()!;
      selection.setBaseAndExtent(text, 0, text, 5);
      update(lead + start + end);
      return root.querySelector(selector) === first && selection.toString() === 'Alpha'
        && root.innerHTML === full(lead + start + end);
    }));
  });
  expect(results).toEqual([true, true, true, true, true, true]);
});

test('sanitizes hostile content on append and on full fallback', async ({ page }) => {
  const lead = 'First paragraph.\n\nSecond paragraph.\n';
  const streamed = lead + '\n[bad](javascript:alert%281%29) and [safe](https://example.org).\n\n';
  const hostile = streamed + [
    '<script>window.markdownInjected = true</script>',
    '<img src="missing" onerror="window.markdownInjected = true">',
    '<button class="code-bar" onclick="window.markdownInjected = true">Injected control</button>',
    '<a href="jav&#x61;script:alert(1)" data-secret="x" aria-label="injected">encoded</a>',
    '<pre><code class="application-hook" onclick="window.markdownInjected = true">raw code</code></pre>',
    '<svg><a xlink:href="javascript:alert(1)">SVG link</a></svg>'
  ].join('\n\n');
  await page.evaluate(({ lead, streamed }) => {
    const { update } = window.markdownFixture;
    update('First paragraph.\n\n');
    update(lead);
    update(streamed);
  }, { lead, streamed });
  const root = page.locator('.markdown');
  await expect(root.locator('a[href]')).toHaveCount(1);
  const safe = root.getByRole('link', { name: 'safe' });
  await expect(safe).toHaveAttribute('target', '_blank');
  await expect(safe).toHaveAttribute('rel', 'noopener noreferrer');
  const previous = await root.locator('p').first().elementHandle();
  await page.evaluate(text => window.markdownFixture.update(text), hostile);
  expect(await previous.evaluate(el => el.isConnected)).toBe(false);
  // Only the two toolbar icons created by the renderer after sanitization may be SVGs.
  await expect(root.locator('script, svg:not(.code-bar > button > svg), img, [onclick], [onerror], [data-secret], code[class]')).toHaveCount(0);
  await expect(root.locator('.code-bar > button > svg[aria-hidden="true"]')).toHaveCount(2);
  await expect(root.locator('a[href]')).toHaveCount(1);
  await expect(root.getByRole('button', { name: 'Injected control' })).toHaveCount(0);
  await expect(root.locator('.code-bar')).toHaveCount(1);
  await expect(root.getByRole('button', { name: 'Copy code' })).toHaveCount(1);
  expect(await page.evaluate(() => Object.hasOwn(window, 'markdownInjected'))).toBe(false);
  expect(await root.innerHTML()).toBe(await page.evaluate(text => window.markdownFixture.full(text), hostile));
});

for (const { name, chunks, replaceAt = 0 } of [
  { name: 'inline HTML in a list', chunks: ['\n- Inline <em>HTML</em>.\n'] },
  { name: 'inline HTML in a table', chunks: ['\n| Heading |\n| --- |\n| <em>HTML</em> |\n'] },
  { name: 'block HTML in a quote', chunks: ['\n> <div>HTML</div>\n'] },
  { name: 'unclosed inline HTML', chunks: ['\nInline <strong>\n'] },
  { name: 'definition before use', chunks: ['\n[ref]: https://example.com\n', '\n[Use][ref]\n'] },
  { name: 'definition after use', chunks: ['\n[Use][ref]\n', '\n[ref]: https://example.com\n'], replaceAt: 1 },
  { name: 'CRLF', chunks: ['\nNew paragraph.\r\n'] },
  { name: 'literal angle brackets and definition punctuation', replaceAt: null, chunks: [
    '\n```ts\nconst value: Box<T> = a < b; // x[i]: y\n',
    '```\n\nInline `<T> x[i]: y` and plain a < b or x[i]: y.\n'
  ] }
]) {
  test((replaceAt === null ? 'keeps' : 'replaces') + ' settled DOM when streaming ' + name, async ({ page }) => {
    const result = await page.evaluate(({ replaceAt, chunks }) => {
      const { update, full } = window.markdownFixture;
      const root = document.querySelector('.markdown')!;
      let reply = 'First paragraph.\n\nSecond paragraph.\n';
      update('First paragraph.\n\n');
      update(reply);
      const first = root.firstChild;
      for (const [index, chunk] of [...chunks, '\nAnother paragraph.\n', '\nLast paragraph.'].entries()) {
        reply += chunk;
        update(reply);
        if (root.innerHTML !== full(reply)) return { mismatchAt: reply };
        const shouldRetain = replaceAt === null || index < replaceAt;
        if ((root.firstChild === first) !== shouldRetain) {
          return { unexpectedIdentityAt: reply };
        }
      }
      return null;
    }, { replaceAt, chunks });
    expect(result).toBeNull();
  });
}

test('matches a full render for seeded Markdown streams', async ({ page }) => {
  const mismatch = await page.evaluate(() => {
    const fragments = [
      'Plain text and **bold**.', '# Heading', 'Setext\n======', 'Second level\n---',
      '- tight\n- list', '- loose\n\n  paragraph\n\n- next', '1. outer\n   - inner\n     - nested',
      '> quote\n>\n> > nested', '| A | B |\n| --- | --- |\n| one | two |',
      '```ts\nconst x: Box<T> = a < b;\n```', '    indented\n    code', '***',
      'Code `<T>` and `x[i]: y`.', 'Plain a < b and x[i]: y.', '<https://example.com>',
      'Inline <strong>HTML</strong>.', '<div>Block HTML</div>', '[ref]: https://example.com',
      'A [reference][ref].', '<img src=x onerror=alert(1)>', '<script>alert(1)</script>',
      'Inline <strong>', '> - Nested <em>HTML</em>.', '| A |\n| --- |\n| <em>B</em> |'
    ];
    let seed = 0x6b31f948;
    function random(limit: number) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % limit;
    }
    for (let index = 0; index < 180; index++) {
      const count = 3 + random(9);
      const available = index % 2 ? fragments : fragments.slice(0, 15);
      const text = Array.from({ length: count }, () => available[random(available.length)]).join('\n\n');
      const offsets: number[] = [];
      for (let offset = 0; offset < text.length;) {
        offset = Math.min(text.length, offset + 1 + random(37));
        offsets.push(offset);
      }
      const mismatch = window.markdownFixture.compareStream(text, offsets);
      if (mismatch) return { index, ...mismatch };
    }
    return null;
  });
  expect(mismatch).toBeNull();
});

test('keeps unlabeled citations visible after sanitizing links', async ({ page }) => {
  const url = 'https://rail.example/timetable?line=E&lang=en#times';
  const text = `Every 20 minutes ([](${url})). [ ](${url}) [**Details**](${url}) ![](${url}) [](javascript:alert%281%29)`;
  await page.evaluate(text => window.markdownFixture.update(text), text);
  const root = page.locator('.markdown');
  await expect(root.getByRole('link')).toHaveCount(4);
  await expect(root.getByRole('link', { name: url, exact: true })).toHaveCount(3);
  await expect(root.getByRole('link').first()).toBeVisible();
  await expect(root.getByRole('link').first()).toHaveAttribute('href', url);
  await expect(root.getByRole('link', { name: 'Details' }).locator('strong')).toBeVisible();
});
