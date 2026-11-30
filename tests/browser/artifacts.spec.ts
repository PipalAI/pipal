import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { webArtifactsExtension } from '@pipal/core/web-artifacts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

const html = `<!doctype html>
<button id="increment">Count 0</button>
<form id="greet"><input id="name" value="Ada"><button>Greet</button></form>
<button id="ask">Ask</button>
<form action="./form-probe"><button>Leave</button></form>
<p id="greeting"></p><p id="evaluated"></p><p id="answer"></p>
<p id="parent"></p><p id="storage"></p><p id="network"></p>
<script>
  const show = (id, text) => { document.getElementById(id).textContent = text; };
  let count = 0;
  document.getElementById('increment').onclick = event => { event.target.textContent = 'Count ' + ++count; };
  document.getElementById('greet').onsubmit = event => {
    event.preventDefault();
    show('greeting', 'Hello, ' + document.getElementById('name').value);
  };
  document.getElementById('ask').onclick = () => show('answer', confirm('Proceed?') ? 'Confirmed' : 'Not confirmed');
  try { show('evaluated', 'Evaluated ' + eval('6 * 7')); } catch { show('evaluated', 'Eval blocked'); }
  try { show('parent', window.parent.document.title); } catch { show('parent', 'Parent access blocked'); }
  try { localStorage.setItem('probe', '1'); show('storage', 'Storage available'); } catch { show('storage', 'Storage blocked'); }
  fetch('./network-probe').then(() => show('network', 'Request succeeded')).catch(() => show('network', 'Network request blocked'));
</script>`;

async function signIn(page: Page, url: string, token: string) {
  await page.goto(url);
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Open workspace' }).click();
}

async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
}

test('publishes, previews and downloads an isolated web artifact', async ({ page, request }) => {
  await withBrowserHost({
    extensions: [webArtifactsExtension], profiles: [{
      id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: [webArtifactsExtension.name]
    }],
    mockResponse: ctx => ctx.messages.some(message => message.role === 'toolResult')
      ? fauxAssistantMessage('The counter is ready.')
      : fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Interactive counter', html }), { stopReason: 'toolUse' })
  }, async ({ url, token }) => {
    const probes: string[] = [];
    page.on('request', request => {
      if (/\/(network|form)-probe/.test(request.url())) probes.push(request.url());
    });
    const dialogs: string[] = [];
    page.on('dialog', dialog => { dialogs.push(dialog.message()); return dialog.accept(); });
    await signIn(page, url, token);
    await send(page, 'Make an interactive counter.');

    const card = page.getByRole('region', { name: 'Interactive counter' });
    const iframe = card.locator('iframe');
    await expect(card).toBeVisible();
    await expect(iframe).toHaveCount(0);
    await card.getByRole('button', { name: 'Open preview' }).click();
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
    const preview = iframe.contentFrame();
    await preview.getByRole('button', { name: 'Count 0' }).click();
    await expect(preview.getByRole('button', { name: 'Count 1' })).toBeVisible();
    await preview.getByRole('button', { name: 'Greet' }).click();
    await expect(preview.getByText('Hello, Ada')).toBeVisible();
    await expect(preview.getByText('Evaluated 42')).toBeVisible();
    await preview.getByRole('button', { name: 'Ask' }).click();
    await expect(preview.getByText('Confirmed', { exact: true })).toBeVisible();
    expect(dialogs).toEqual(['Proceed?']);
    await expect(preview.getByText('Parent access blocked')).toBeVisible();
    await expect(preview.getByText('Storage blocked')).toBeVisible();
    await expect(preview.getByText('Network request blocked')).toBeVisible();
    // Forms handled in JavaScript work, but a real submission cannot navigate the frame.
    await preview.getByRole('button', { name: 'Leave' }).click();
    await expect(preview.getByRole('button', { name: 'Count 1' })).toBeVisible();
    expect(probes).toEqual([]);
    const previewUrl = new URL((await iframe.getAttribute('src'))!, url).href;
    await card.getByRole('button', { name: 'Close preview' }).click();
    await expect(iframe).toHaveCount(0);
    expect((await page.request.get(previewUrl)).status()).toBe(403);
    expect((await request.get(previewUrl)).status()).toBe(401);

    const download = page.waitForEvent('download');
    await card.getByRole('link', { name: 'Download HTML' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('Interactive-counter.html');
    expect(await readFile(await file.path(), 'utf8')).toBe(html);
    await page.reload();
    await expect(card.getByRole('button', { name: 'Open preview' })).toBeVisible();
    await expect(iframe).toHaveCount(0);
    expect(probes).toEqual([]);
  });
});

test('shows a specialist’s artifact with its delegate result and revises it from the parent chat', async ({ page }) => {
  let revises = '';
  await withBrowserHost({
    extensions: [webArtifactsExtension], profiles: [
      { id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: [webArtifactsExtension.name], delegates: ['developer'] },
      { id: 'developer', name: 'Developer', model: 'faux/faux-1', instructions: '', extensions: [webArtifactsExtension.name] }
    ],
    mockResponse: ctx => {
      const answered = ctx.messages.at(-1)?.role === 'toolResult';
      switch (contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '')) {
        case 'Build the counter.':
          return answered ? fauxAssistantMessage('Published the counter.')
            : fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Delegated counter', html }), { stopReason: 'toolUse' });
        case 'Make it blue.':
          return answered ? fauxAssistantMessage('Revised the counter.')
            : fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Blue counter', html, revises }), { stopReason: 'toolUse' });
        default:
          return answered ? fauxAssistantMessage('Developer built it.')
            : fauxAssistantMessage(fauxToolCall('delegate', { profile: 'developer', task: 'Build the counter.' }), { stopReason: 'toolUse' });
      }
    }
  }, async ({ url, token }) => {
    await signIn(page, url, token);
    await send(page, 'Ask Developer for a counter.');
    await expect(page.getByText('Developer built it.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Developer transcript/ })).toHaveAttribute('aria-expanded', 'false');
    const card = page.getByRole('region', { name: 'Delegated counter' });
    await expect(card).toHaveCount(1);
    await card.getByRole('button', { name: 'Open preview' }).click();
    const preview = card.locator('iframe').contentFrame();
    await preview.getByRole('button', { name: 'Count 0' }).click();
    await expect(preview.getByRole('button', { name: 'Count 1' })).toBeVisible();
    await page.reload();
    await expect(card.getByRole('button', { name: 'Open preview' })).toBeVisible();

    revises = /\/artifacts\/(\d+)\/download$/.exec((await card.getByRole('link', { name: 'Download HTML' }).getAttribute('href'))!)![1];
    await send(page, 'Make it blue.');
    await expect(page.getByText('Revised the counter.', { exact: true })).toBeVisible();
    const revision = page.getByRole('region', { name: 'Blue counter' });
    await expect(revision).toBeVisible();
    await revision.getByRole('button', { name: 'Open preview' }).click();
    await expect(revision.locator('iframe').contentFrame().getByRole('button', { name: 'Count 0' })).toBeVisible();
  });
});
