import assert from 'node:assert/strict';
import { test } from 'vitest';
import { toMarkdown } from '../src/extensions/shade/notes/capture.js';
import { editorBlocks, highlight, renderMarkdown, toggleTask, toggleTaskAt } from '../src/extensions/shade/notes/markdown.js';

interface FixtureElement {
  nodeName: string;
  nodeType: number;
  childNodes: (FixtureElement | { nodeType: number; nodeValue: string })[];
  getAttribute(key: string): string | null;
}

function element(name: string, children: (string | FixtureElement)[], attributes: Record<string, string> = {}): FixtureElement {
  return {
    nodeName: name,
    nodeType: 1,
    childNodes: children.map(child => typeof child === 'string' ? { nodeType: 3, nodeValue: child } : child),
    getAttribute: key => attributes[key] ?? null
  };
}

test('visits each element once while keeping literal code and choosing longer delimiters', () => {
  const row = element('article', [
    element('p', ['See ', element('code', ['a`b'])]),
    element('pre', [element('code', ['   ```\n', element('strong', ['literal ']), element('br', []), 'end\n'], { class: 'language-js' })])
  ]);
  const seen = new Set<FixtureElement>();
  const markdown = toMarkdown(row, { skip(node) {
    assert.ok(!seen.has(node));
    seen.add(node);
    return false;
  } });
  assert.equal(markdown, 'See `` a`b ``\n\n````js\n   ```\nliteral \nend\n````');
});

test('keeps whitespace outside marks and links while preserving deep code indentation', () => {
  const indent = ' '.repeat(8192);
  const row = element('article', [
    element('p', ['See', element('strong', [' x ']),
      element('a', ['a', element('br', []), 'b '], { href: 'https://example.com/doc' }), 'here']),
    element('pre', ['\n' + indent + 'value  \n'])
  ]);
  assert.equal(toMarkdown(row), 'See **x** [a b](https://example.com/doc) here\n\n```\n' + indent + 'value\n```');
});

test('retains exponents and subscripts when quoting a numbered step', () => {
  const step = element('li', ['2', element('sup', ['10']), ' and H', element('sub', ['2']), 'O']);
  assert.equal(toMarkdown(element('ol', [step], { start: '3' })), '3. 2<sup>10</sup> and H<sub>2</sub>O');
});

test('captures Pipal task glyphs as editable Markdown checkboxes', () => {
  const list = element('ul', [
    element('li', ['☑ Done']),
    element('li', [element('p', ['☐ ', element('strong', ['Next'])])]),
    element('li', ['Mention ☑ inline'])
  ]);
  const markdown = toMarkdown(list);
  assert.equal(markdown, '- [x] Done\n- [ ] **Next**\n- Mention ☑ inline');
  assert.match(renderMarkdown(markdown), /<input type="checkbox" data-line="0" checked>/);
});

test('captures the task state when the selection starts inside its label', () => {
  const text = '☐ literal ☐ character';
  const list = element('li', [text]);
  const from = text.lastIndexOf('☐');
  assert.equal(toMarkdown(list, { text: (node, end) => node.nodeValue.slice(from, end) }), '- [ ] ☐ character');
});

test('keeps literal glyphs following checkbox inputs in full and partial selections', () => {
  const text = '☐ one or ☑ two';
  const list = element('li', [element('input', [], { type: 'checkbox', checked: '' }), text]);
  assert.equal(toMarkdown(list), '- [x] ☐ one or ☑ two');
  const from = text.indexOf('☑');
  assert.equal(toMarkdown(list, { text: (node, end) => node.nodeValue.slice(from, end) }), '- [x] ☑ two');
});

test('keeps aligned table columns when capturing all or part of a table', () => {
  const headers = ['Left', 'Center', 'Right', 'Default'].map((name, i) =>
    element('th', [name], { align: ['left', 'center', 'right'][i] }));
  const values = ['1', '2|3', '4', '5'].map((value, i) =>
    element('td', [value], { align: ['left', 'center', 'right'][i] }));
  const table = element('table', [element('tr', headers), element('tr', values)]);
  const markdown = toMarkdown(table);
  assert.equal(markdown,
    '| Left | Center | Right | Default |\n| :--- | :---: | ---: | --- |\n| 1 | 2\\|3 | 4 | 5 |');
  assert.equal(renderMarkdown(markdown),
    '<table><thead><tr><th align="left">Left</th><th align="center">Center</th><th align="right">Right</th><th>Default</th></tr></thead>' +
    '<tbody><tr><td align="left">1</td><td align="center">2|3</td><td align="right">4</td><td>5</td></tr></tbody></table>');
  const omitted = new Set([headers[0], headers[1], values[2], values[3]]);
  assert.equal(toMarkdown(table, { skip: node => omitted.has(node) }),
    '|  |  | Right | Default |\n| :--- | :---: | ---: | --- |\n| 1 | 2\\|3 |  |  |');
});

test('renders safe inline Markdown in header and body cells', () => {
  const markdown = '**Name** | _Info_\n--- | ---\n' +
    '[`run`](https://example.com) | `<x>|y`\n<img src=x onerror=alert(1)> | [x](javascript:alert(1))';
  assert.equal(renderMarkdown(markdown),
    '<table><thead><tr><th><strong>Name</strong></th><th><em>Info</em></th></tr></thead><tbody>' +
    '<tr><td><a href="https://example.com" target="_blank" rel="noopener noreferrer"><code>run</code></a></td><td><code>&lt;x&gt;|y</code></td></tr>' +
    '<tr><td>&lt;img src=x onerror=alert(1)&gt;</td><td>[x](javascript:alert(1))</td></tr></tbody></table>');
});

test('keeps escaped and code-span pipes inside a cell, including at row edges', () => {
  assert.equal(renderMarkdown('\\|Head | `a|b`\n| --- | --- |\n`x\\|y` | tail\\|\n`` x`|y `` | done'),
    '<table><thead><tr><th>|Head</th><th><code>a|b</code></th></tr></thead>' +
    '<tbody><tr><td><code>x|y</code></td><td>tail|</td></tr><tr><td><code>x`|y</code></td><td>done</td></tr></tbody></table>');
});

test('pads short rows and drops cells past the header width', () => {
  assert.equal(renderMarkdown('| Item | Count\n--- | ---: |\nApples\n| Pears | 2 | extra |'),
    '<table><thead><tr><th>Item</th><th align="right">Count</th></tr></thead><tbody>' +
    '<tr><td>Apples</td><td align="right"></td></tr><tr><td>Pears</td><td align="right">2</td></tr></tbody></table>');
});

test('requires a valid delimiter for every header cell', () => {
  for (const next of ['plain text', '| --- |', '--- | :', '--- | ---x']) {
    assert.equal(renderMarkdown('a | b\n' + next), '<p>a | b<br>' + next + '</p>');
  }
  assert.equal(renderMarkdown('title\n---'), '<p>title</p><hr>');
});

test('starts a header-only table after prose inside a blockquote', () => {
  assert.equal(renderMarkdown('> Intro\n> A | B\n> :- | -:'),
    '<blockquote><p>Intro</p><table><thead><tr><th align="left">A</th><th align="right">B</th></tr></thead></table></blockquote>');
});

test('keeps fenced tables literal and task line numbers after a table', () => {
  const markdown = '~~~\nA | B\n--- | ---\n~~~\n| A |\n| --- |\n| 1 |\n- [ ] review A | B';
  assert.equal(renderMarkdown(markdown),
    '<pre><code>A | B\n--- | ---</code></pre><table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>' +
    '<ul><li class="task-list-item"><label><input type="checkbox" data-line="7"> review A | B</label></li></ul>');
});

test('renders code and emphasis inside preview link labels', () => {
  assert.equal(renderMarkdown('[`fetch`](https://example.com/a)'),
    '<p><a href="https://example.com/a" target="_blank" rel="noopener noreferrer"><code>fetch</code></a></p>');
  assert.equal(renderMarkdown('[**bold** and `code`](https://example.com)'),
    '<p><a href="https://example.com" target="_blank" rel="noopener noreferrer"><strong>bold</strong> and <code>code</code></a></p>');
});

test('keeps code literal and escapes unsafe markup in previews', () => {
  assert.equal(renderMarkdown('`[a](https://b.com)`'), '<p><code>[a](https://b.com)</code></p>');
  assert.equal(renderMarkdown('<img src=x onerror=alert(1)> [x](javascript:alert(1))'),
    '<p>&lt;img src=x onerror=alert(1)&gt; [x](javascript:alert(1))</p>');
  const html = renderMarkdown('[a](https://x.com/`c`)');
  assert.doesNotMatch(html, /[\u0001\u0002]/);
  assert.match(html, /<code>c<\/code>/);
});

test('uses matching code fences in the preview and highlighter', () => {
  const markdown = '````md\n```js\nlet a = 1;\n```\n````\nafter';
  assert.equal(renderMarkdown(markdown), '<pre><code class="language-md">```js\nlet a = 1;\n```</code></pre><p>after</p>');
  assert.equal(highlight(markdown).split('\n').at(-1), 'after');
  assert.equal(renderMarkdown('```js\nlet a = 1;\n```\nafter'),
    '<pre><code class="language-js">let a = 1;</code></pre><p>after</p>');
});

test('reuses unchanged lines after an edit unless their code fence changes', () => {
  const note = '~~~md\n' + '\n'.repeat(64) + '**literal**\n~~~\n**bold**\n';
  const blocks = editorBlocks(note);
  assert.ok(blocks.length > 1);
  const inserted = editorBlocks('Title\n' + note, blocks);
  assert.equal(inserted.at(-1), blocks.at(-1));
  const changed = note.replace('~~~md', 'Title');
  const updated = editorBlocks(changed, inserted);
  assert.notEqual(updated.at(-1), inserted.at(-1));
  assert.equal(updated.map(({ text, fence }) => highlight(text, fence)).join(''), highlight(changed));
});

test('preview and keyboard edits target the same task in a nested quote', () => {
  const body = '\n> > 1. [X] Check\n- [ ] Next';
  const at = body.indexOf('X');
  const change = { from: at, to: at + 1, insert: ' ' };
  assert.deepEqual(toggleTask(body, 1), change);
  assert.deepEqual(toggleTaskAt(body, at), { ...change, select: [at, at] });
  assert.equal(toggleTaskAt(body, 0), null);
  assert.equal(toggleTask(body, 3), null);
  assert.equal(toggleTask(body, 2)?.insert, 'x');
  assert.equal(toggleTask('- [x](url)', 0), null);
});
