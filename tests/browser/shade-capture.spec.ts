import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const chat = 'https://shade.test/chats/fixture';
const capture = await readFile(new URL('../../packages/web/src/extensions/shade/notes/capture.js', import.meta.url), 'utf8');

async function fixture(page: Page, rows: string, hash: string) {
  await page.route('https://shade.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/notes/capture.js') return route.fulfill({ contentType: 'text/javascript', body: capture });
    if (path !== '/chats/fixture') return route.abort();
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><meta charset="utf-8"><header data-pipal-region="header"><h1>Fixture chat</h1></header>
        <div data-pipal-region="transcript"><div class="thread transcript-flow">${rows}</div></div>`
    });
  });
  await page.goto(chat + hash);
}

function clip(page: Page, from: string, start: number, to: string, end: number) {
  return page.evaluate(async ({ from, start, to, end }) => {
    const { captureSelection } = await import(new URL('/notes/capture.js', location.href).href);
    const range = new Range();
    range.setStart(document.getElementById(from)!.firstChild!, start);
    range.setEnd(document.getElementById(to)!.firstChild!, end);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const { body, source } = captureSelection();
    return { body, source };
  }, { from, start, to, end });
}

test('captures real tool-only and mixed ranges with visible content in order', async ({ page }) => {
  await fixture(page, `
    <article id="message-before" data-message-id="before"><table><tr><td id="before">Before</td></tr></table></article>
    <details class="tool-activity"><summary class="activity-heading"><span id="single">Read</span></summary><pre>Hidden result</pre></details>
    <details class="tool-group"><summary class="activity-heading"><strong id="group">2 tool calls</strong></summary>
      <details class="tool-activity" open><summary>Hidden tool</summary><pre>Hidden group result</pre></details>
    </details>
    <section class="delegate-transcript transcript-flow">
      <article data-message-id="delegate">Delegate text</article>
    </section>
    <article id="message-selected" data-message-id="selected">
      <div class="speaker">Pipal</div>
      <p>See <a href="/guide">guide</a><span hidden>Hidden prose</span>.</p>
      <div class="actions">Copy message</div>
    </article>
    <details class="tool-group" open><summary>2 more tool calls</summary>
      <details class="tool-activity" open><summary>Output</summary><pre id="output">    first\n  second line</pre></details>
    </details>`, '#message-before');

  expect(await clip(page, 'single', 0, 'group', 12)).toEqual({
    body: '**Tool:**\nRead\n\n**Tool:**\n**2 tool calls**',
    source: { title: 'Fixture chat', url: chat }
  });
  expect(await clip(page, 'output', 12, 'output', 18)).toEqual({
    body: '```\nsecond\n```',
    source: { title: 'Fixture chat', url: chat }
  });
  expect(await clip(page, 'before', 6, 'output', 18)).toEqual({
    body: [
      '**Tool:**\nRead', '**Tool:**\n**2 tool calls**', '**Pipal:**\nSee [guide](https://shade.test/guide).',
      '**Tool:**\n2 more tool calls\n\nOutput\n\n```\n    first\n  second\n```'
    ].join('\n\n'),
    source: { title: 'Fixture chat', url: chat + '#message-selected' }
  });
});

test('marks an unloaded interval when a note spans a message link and the latest reply', async ({ page }) => {
  await fixture(page, `
    <article data-message-id="5.0"><p id="from">Earlier</p></article>
    <div class="history-gap"><button>Load messages in between</button></div>
    <article data-message-id="90.0"><p id="to">Later</p></article>`, '#message-5.0');
  expect((await clip(page, 'from', 0, 'to', 5)).body)
    .toBe('**Message:**\nEarlier\n\n_Intervening messages omitted._\n\n**Message:**\nLater');
  expect((await clip(page, 'to', 0, 'to', 5)).body).toBe('Later');
});

test('bounds capture to selected rows when the range starts between messages', async ({ page }) => {
  await fixture(page, `
    <article data-message-id="1">One</article>
    <article data-message-id="2">Two</article><!-- separator -->
    <article data-message-id="3">Three</article>
    <article data-message-id="4">Four</article>`, '');
  const bodies = await page.evaluate(async () => {
    const { captureSelection } = await import(new URL('/notes/capture.js', location.href).href);
    const flow = document.querySelector<HTMLElement>('.transcript-flow')!;
    const range = new Range();
    range.setStartBefore(flow.children[1]);
    range.setEndAfter(flow.children[2]);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const middle = captureSelection().body;
    range.selectNode(flow);
    const all = captureSelection().body;
    flow.style.transform = 'translateY(200vh)';
    return [middle, all, captureSelection()];
  });
  expect(bodies).toEqual([
    '**Message:**\nTwo\n\n**Message:**\nThree',
    ['One', 'Two', 'Three', 'Four'].map(text => '**Message:**\n' + text).join('\n\n'),
    null
  ]);
});

test('captures a workspace switch and a routine in its original workspace', async ({ page }) => {
  const change = 'Workspace changed from Docker to This machine · My project.';
  await fixture(page, `
    <article id="message-42.0" data-message-id="42.0"><div class="workspace-change" id="change">${change}</div></article>
    <article id="message-43.0" data-message-id="43.0" class="user">
      <div class="bubble"><div class="speaker">Routine · Daily build · Docker</div><div class="plain" id="prompt">Build it</div></div>
    </article>`, '#message-43.0');
  expect(await clip(page, 'change', 0, 'prompt', 8)).toEqual({
    body: change + '\n\n**Routine · Daily build · Docker:**\nBuild it',
    source: { title: 'Fixture chat', url: chat + '#message-42.0' }
  });
});

test('captures attachment names without embedding private upload URLs or PDF controls', async ({ page }) => {
  await fixture(page, `
    <article data-message-id="7.0"><div class="plain" id="intro">Compare</div>
      <ul class="sent-files"><li><a href="/api/v1/uploads/a"><img alt=""><span>map.png</span></a></li>
        <li><a href="/api/v1/uploads/b"><span>report.pdf</span></a><small>text</small></li></ul>
      <p id="end">Please</p>
    </article>`, '');
  expect((await clip(page, 'intro', 0, 'end', 6)).body).toBe('Compare\n\n- map.png\n- report.pdf\n\nPlease');
});

test('clips a long reply without checking every sibling and keeps list and column offsets', async ({ page }) => {
  await fixture(page, `
    <article data-message-id="1"><ol start="7">
      <li hidden>Hidden</li><li>Earlier</li><li>☐ <strong id="task">Keep this</strong></li>
    </ol><table>
      <tr><td>First</td><td id="second">Second</td><td>Third</td></tr>
      <tr><td id="last">Last</td><td>Skip</td><td>Skip</td></tr>
    </table>${'<p>Unselected</p>'.repeat(200)}</article>`, '');
  const result = await page.evaluate(async () => {
    const { captureSelection } = await import(new URL('/notes/capture.js', location.href).href);
    const select = (a: string, b: string) => {
      getSelection()!.setBaseAndExtent(document.getElementById(a)!.firstChild!, 0, document.getElementById(b)!.firstChild!, 4);
      return captureSelection().body;
    };
    const original = Range.prototype.intersectsNode;
    let checks = 0;
    Range.prototype.intersectsNode = function (node) { checks++; return original.call(this, node); };
    try {
      return { task: select('task', 'task'), table: select('second', 'last'), checks };
    } finally { Range.prototype.intersectsNode = original; }
  });
  expect(result.task).toBe('9. [ ] **Keep**');
  expect(result.table).toBe('|  | Second | Third |\n| --- | --- | --- |\n| Last |  |  |');
  expect(result.checks).toBeLessThan(40);
});
