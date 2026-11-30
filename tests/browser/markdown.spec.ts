import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import type {} from '../../packages/web/test/markdown-fixture.svelte.ts';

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
      const { update, full } = window.markdownFixture;
      const root = document.querySelector('.markdown')!;
      const lead = 'An earlier **settled** paragraph.\n\nAnother earlier paragraph.\n\n';
      for (let shift = 0; shift < 64; shift++) {
        update('');
        const reply = lead + 'x'.repeat(64 + shift) + '\n\n' + markdown + '\n\nClosing paragraph.\n\nThe end.';
        for (let offset = 64; ; offset += 64) {
          const prefix = reply.slice(0, offset);
          update(prefix);
          const expected = full(prefix);
          if (root.innerHTML !== expected) return { shift, offset, prefix, actual: root.innerHTML, expected };
          if (prefix.length === reply.length) break;
        }
      }
      return null;
    }, markdown);
    expect(mismatches).toBeNull();
  });
}

for (const [name, chunks] of Object.entries({
  'multiline reference title': ['[r]: / "a\n\nb\n', '"'],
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

test('recognizes a multiline definition completed inside a nested quote', async ({ page }) => {
  const mismatch = await page.evaluate(() => {
    const lead = '[Read][r]\n\nAnother paragraph.\n';
    const partial = lead + '\n- > [r]: /docs "a\n  >\n  > b\n';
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
      updatedOpen: currentOpen !== open && currentOpen.textContent === 'const value = 42;\n',
      keptWrap: currentOpenWrap === openWrap && openWrap.getAttribute('aria-pressed') === 'true'
        && settledWrap.getAttribute('aria-pressed') === 'false',
      keptFocus,
      keptSelection: selection.anchorNode === paragraph && selection.anchorOffset === 2
        && selection.focusNode === paragraph && selection.focusOffset === 12
    };
  });
  expect(result).toEqual({ keptSettled: true, updatedOpen: true, keptWrap: true, keptFocus: true, keptSelection: true });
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
  await expect(root.locator('script, svg, img, [onclick], [onerror], [data-secret], code[class]')).toHaveCount(0);
  await expect(root.locator('a[href]')).toHaveCount(1);
  await expect(root.getByRole('button', { name: 'Injected control' })).toHaveCount(0);
  await expect(root.locator('.code-bar')).toHaveCount(1);
  await expect(root.getByRole('button', { name: 'Copy code' })).toHaveCount(1);
  expect(await page.evaluate(() => Object.hasOwn(window, 'markdownInjected'))).toBe(false);
  expect(await root.innerHTML()).toBe(await page.evaluate(text => window.markdownFixture.full(text), hostile));
});

test('keeps settled DOM when angle brackets and definition punctuation are literal', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { update, full } = window.markdownFixture;
    const root = document.querySelector('.markdown')!;
    const lead = 'First paragraph.\n\nSecond paragraph.\n';
    update('First paragraph.\n\n');
    update(lead);
    const first = root.firstChild;
    let reply = lead;
    for (const chunk of [
      '\n```ts\nconst value: Box<T> = a < b; // x[i]: y\n',
      '```\n\nInline `<T> x[i]: y` and plain a < b or x[i]: y.\n',
      '\nAnother paragraph.\n',
      '\nLast paragraph.'
    ]) {
      reply += chunk;
      update(reply);
      if (root.firstChild !== first) return { replacedAt: reply };
      if (root.innerHTML !== full(reply)) return { mismatchAt: reply };
    }
    return null;
  });
  expect(result).toBeNull();
});

for (const [name, chunks] of Object.entries({
  'inline HTML in a list': ['\n- Inline <em>HTML</em>.\n'],
  'inline HTML in a table': ['\n| Heading |\n| --- |\n| <em>HTML</em> |\n'],
  'block HTML in a quote': ['\n> <div>HTML</div>\n'],
  'unclosed inline HTML': ['\nInline <strong>\n'],
  'definition before use': ['\n[ref]: https://example.com\n', '\n[Use][ref]\n'],
  'definition after use': ['\n[Use][ref]\n', '\n[ref]: https://example.com\n'],
  'CRLF': ['\nNew paragraph.\r\n']
})) {
  test('replaces settled DOM when streaming ' + name, async ({ page }) => {
    const result = await page.evaluate(({ name, chunks }) => {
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
        if ((root.firstChild === first) !== (name === 'definition after use' && index === 0)) {
          return { unexpectedIdentityAt: reply };
        }
      }
      return null;
    }, { name, chunks });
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
