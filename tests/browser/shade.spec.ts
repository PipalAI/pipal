import { expect } from '@playwright/test';
import { openWorkspace, send } from './actions.ts';
import { test } from './harness.ts';

test('keeps the new-chat readout and message box in view on short screens', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  const home = page.locator('.shade-home');
  await expect(home.getByRole('button', { name: 'Enabled features' })).toBeVisible();
  for (const [width, height] of [[320, 480], [393, 695], [844, 390]]) {
    await page.setViewportSize({ width, height });
    await expect(home.getByRole('heading', { name: 'runtime' })).toBeInViewport({ ratio: 1 });
    await expect(home.getByRole('heading', { name: 'workspace' })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.locator('main .transcript')).toHaveJSProperty('scrollTop', 0);
  }
});

test('keeps focus inside Enabled features and restores it without sending a draft', async ({ page, harness, message }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await openWorkspace(page, harness);
  await message.fill('Unsent draft');
  const trigger = page.getByRole('button', { name: 'Enabled features' });
  await trigger.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Enabled features' });
  await expect(dialog.getByRole('button', { name: 'Close features' })).toBeFocused();
  await page.keyboard.press('PageDown');
  await expect.poll(() => dialog.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(message).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('heading', { name: 'Chat interface' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(trigger).toBeFocused();
  await expect(message).toHaveValue('Unsent draft');
});

test('Shade starts in Starship Dawn and restores saved choices after a browser opt-out', async ({ page, harness, isMobile, message }) => {
  const root = page.locator('html');
  const notes = page.getByRole('button', { name: 'Notes', exact: true });
  const home = page.getByRole('heading', { name: 'What are we working on?' });
  const palettes = page.locator('meta[name="pipal-theme"][data-extension="shade"]');
  const requests: string[] = [];
  page.on('request', request => {
    if (request.url().includes('/api/v1/extensions')) requests.push(request.url());
  });
  async function toggle(enabled: boolean) {
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await settings.getByRole('tab', { name: 'Extensions' }).click();
    const shade = settings.getByRole('checkbox', { name: 'shade', exact: true });
    await expect(shade).toBeChecked({ checked: !enabled });
    await shade.setChecked(enabled);
    await settings.getByRole('button', { name: 'Reload to apply' }).click();
  }

  await openWorkspace(page, harness);
  await expect(home).toBeInViewport();
  await expect(notes).toBeVisible();
  await expect(root).toHaveAttribute('data-mode', 'dark');
  await expect(root).toHaveAttribute('data-dark-theme', 'shade-starship-dawn');
  await expect(root).toHaveAttribute('data-light-theme', 'shade-catppuccin-latte');
  await expect(root).toHaveAttribute('data-palette', 'shade-starship-dawn');
  await expect(root).toHaveCSS('background-color', 'rgb(30, 40, 43)');
  await expect(root).toHaveAttribute('data-shade-ui-font', 'instrument-sans');
  await expect(root).toHaveAttribute('data-shade-chat-font', 'instrument-sans');
  await expect(root).not.toHaveAttribute('data-shade-size');
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  const appearance = page.getByRole('dialog', { name: 'Appearance' });
  const palette = (name: string) => appearance.getByRole('radio', { name, exact: true });
  await expect(palette('Pipal')).toHaveCount(0);
  await expect(palette('Starship Dawn')).toBeChecked();
  await expect(palette('Starship')).toHaveCount(0);
  await expect(palette('Everforest')).toBeVisible();
  await expect(palette('Catppuccin Latte')).toBeChecked();
  await expect(palette('Tokyo Night')).toBeVisible();
  await expect(palette('Flexoki Light')).toBeVisible();
  const modes = appearance.getByRole('group', { name: 'Color mode', exact: true });
  await expect(modes.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();
  await modes.getByRole('radio', { name: 'System', exact: true }).check();
  await expect(root).toHaveAttribute('data-mode', 'system');
  await expect(root).toHaveAttribute('data-palette', isMobile ? 'shade-starship-dawn' : 'shade-catppuccin-latte');
  await expect(root).toHaveCSS('background-color', isMobile ? 'rgb(30, 40, 43)' : 'rgb(239, 241, 245)');
  await palette('Kanagawa').check();
  await appearance.getByText('Shade preferences').click();
  await appearance.getByRole('combobox', { name: 'UI font' }).selectOption('jetbrains');
  await appearance.getByRole('combobox', { name: 'Chat font' }).selectOption('system');
  const showHome = appearance.getByRole('checkbox', { name: 'Show Shade home panel' });
  await showHome.uncheck();
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible();
  await expect(notes).toBeVisible();
  await showHome.check();
  await expect(home).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(root).toHaveAttribute('data-palette', 'shade-kanagawa');
  await expect(root).toHaveAttribute('data-shade-ui-font', 'jetbrains');
  await expect(root).toHaveAttribute('data-shade-chat-font', 'system');

  requests.length = 0;
  await toggle(false);
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible();
  await expect(home).toHaveCount(0);
  await expect(notes).toHaveCount(0);
  await expect(root).not.toHaveAttribute('data-palette');
  await expect(root).not.toHaveAttribute('data-shade-ui-font');
  await expect(root).not.toHaveAttribute('data-shade-chat-font');
  await expect(message).toHaveCSS('font-family', /Instrument Sans/);
  await expect(palettes).toHaveCount(0);
  await message.fill('/shade');
  await expect(page.getByRole('listbox', { name: 'Slash commands' })).toHaveCount(0);
  expect(requests).toEqual([]);
  await message.clear();
  await toggle(true);
  await expect(home).toBeVisible();
  await expect(notes).toBeVisible();
  await expect(root).toHaveAttribute('data-palette', 'shade-kanagawa');
  await expect(root).toHaveCSS('font-family', /JetBrains Mono/);
  await expect(message).toHaveCSS('font-family', /^system-ui/);
});

test('UI and chat fonts change independently while code stays in JetBrains Mono', async ({ page, harness, message }) => {
  await openWorkspace(page, harness);
  await send(page, 'Try *reading* `example`.');
  const reply = page.locator('.transcript .markdown');
  const prompt = page.locator('article.user .plain');
  const speaker = page.locator('article.user .speaker');
  await expect(reply.locator('code')).toHaveText('example');
  for (const text of [message, prompt, reply]) {
    await expect(text).toHaveCSS('font-family', /Instrument Sans/);
    await expect(text).toHaveCSS('font-size', '16px');
  }
  await expect(speaker).toHaveCSS('font-family', /Instrument Sans/);
  await expect(reply.locator('code')).toHaveCSS('font-family', /JetBrains Mono/);
  const appearance = page.getByRole('dialog', { name: 'Appearance' });
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  await appearance.getByText('Shade preferences').click();
  await appearance.getByRole('combobox', { name: 'UI font' }).selectOption({ label: 'DM Sans' });
  await expect(speaker).toHaveCSS('font-family', /DM Sans/);
  await expect(reply).toHaveCSS('font-family', /Instrument Sans/);
  await appearance.getByRole('combobox', { name: 'Chat font' }).selectOption({ label: 'Literata' });
  await expect(reply).toHaveCSS('font-family', /Literata/);
  await expect(prompt).toHaveCSS('font-family', /Literata/);
  await expect(message).toHaveCSS('font-family', /Literata/);
  await expect(speaker).toHaveCSS('font-family', /DM Sans/);
  await expect(reply.locator('code')).toHaveCSS('font-family', /JetBrains Mono/);
  // A computed font stack alone also passes when the browser falls back to a local font.
  const loaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return Array.from(document.fonts).filter(face => face.status === 'loaded').map(face => face.family);
  });
  expect(loaded).toEqual(expect.arrayContaining(['Instrument Sans', 'Literata', 'DM Sans', 'JetBrains Mono']));
  await page.reload();
  await expect(speaker).toHaveCSS('font-family', /DM Sans/);
  await expect(reply).toHaveCSS('font-family', /Literata/);
  await expect(reply.locator('code')).toHaveCSS('font-family', /JetBrains Mono/);
});

test('Shade carries forward a saved font and accepts separate or combined font commands', async ({ page, harness, message }) => {
  await page.goto(harness.url);
  await page.evaluate(() => localStorage.setItem('pipal.shade.appearance', JSON.stringify({ font: 'fira', size: 'compact' })));
  await openWorkspace(page, harness);
  const root = page.locator('html');
  await expect(root).toHaveCSS('font-family', /Fira Code/);
  await expect(message).toHaveCSS('font-family', /Fira Code/);
  async function command(name: string) {
    await message.fill(name);
    await page.getByRole('option', { name }).click();
  }
  await command('/shade-chat-font-instrument-sans');
  await expect(root).toHaveCSS('font-family', /Fira Code/);
  await expect(message).toHaveCSS('font-family', /Instrument Sans/);
  await command('/shade-ui-font-system');
  await expect(root).toHaveCSS('font-family', /^system-ui/);
  await expect(message).toHaveCSS('font-family', /Instrument Sans/);
  await command('/shade-font-jetbrains');
  await expect(root).toHaveCSS('font-family', /JetBrains Mono/);
  await expect(message).toHaveCSS('font-family', /JetBrains Mono/);
  await expect(root).toHaveAttribute('data-shade-size', 'compact');
});

test('retired Pipal palette selections fall back per scheme without resetting preferences', async ({ page, harness }) => {
  await page.goto(harness.url);
  await page.evaluate(() => localStorage.setItem('pipal.appearance', JSON.stringify({
    darkTheme: 'pipal', lightTheme: 'shade-flexoki-light', mode: 'dark', corners: 'rounded'
  })));
  await page.reload();
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-palette', 'shade-starship-dawn');
  await expect(root).toHaveAttribute('data-light-theme', 'shade-flexoki-light');
  await expect(root).toHaveAttribute('data-mode', 'dark');
  await expect(root).toHaveAttribute('data-corners', 'rounded');
});

test('Shade saves, searches and inserts notes, including interactive Markdown tasks', async ({ page, harness, message, isMobile }) => {
  await openWorkspace(page, harness);
  await expect(page.getByRole('button', { name: 'Notes', exact: true })).toBeVisible();
  await message.fill('/new-note');
  await page.getByRole('option', { name: /\/new-note/ }).click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  const editor = notes.getByRole('textbox', { name: 'Note', exact: true });
  await expect(editor).toHaveCSS('font-family', /JetBrains Mono/);
  await editor.fill('# Packing list\n- [ ] Check **tickets**\n- [x] Bring passport');
  await notes.getByRole('button', { name: 'Preview' }).click();
  await expect(notes.getByRole('button', { name: 'Wrap code lines' })).toHaveCount(0);
  await expect(notes.getByText('tickets', { exact: true })).toHaveCSS('font-family', /Instrument Sans/);
  await notes.getByText('tickets', { exact: true }).click();
  await expect(notes.getByRole('checkbox', { name: 'Check tickets' })).toBeChecked();
  await notes.getByRole('checkbox', { name: 'Bring passport' }).press('Space');
  await expect(notes.getByRole('checkbox', { name: 'Bring passport' })).not.toBeChecked();
  await expect(notes.getByText('Saved', { exact: true })).toBeVisible();
  await notes.getByRole('button', { name: 'Close notes' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Notes', exact: true })).toBeVisible();
  await message.fill('Review this');
  await message.press('Control+k');
  await page.getByRole('combobox', { name: /Search chats/ }).fill('Packing');
  await page.getByRole('option', { name: 'Packing list', exact: true }).click();
  await expect(notes.getByRole('region', { name: 'Note preview' })).toBeFocused();
  await notes.getByRole('button', { name: 'Insert into message' }).click();
  if (isMobile) await expect(notes).toBeHidden();
  await expect(message).toHaveValue('Review this\n\n# Packing list\n- [x] Check **tickets**\n- [ ] Bring passport');
  await expect(message).toBeFocused();
});

test('opening Notes leaves room for chat and preserves the preferred sidebar width', async ({ page, harness }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openWorkspace(page, harness);
  await send(page, 'Check the reading layout');
  await expect(page.locator('.transcript .markdown')).toBeVisible();
  const sidebar = page.getByRole('separator', { name: 'Sidebar width' });
  const preferred = (await sidebar.getAttribute('aria-valuemax'))!;
  await sidebar.press('End');
  await expect(sidebar).toHaveAttribute('aria-valuenow', preferred);
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await page.getByRole('separator', { name: 'Resize notes' }).press('End');
  await expect(sidebar).not.toHaveAttribute('aria-valuenow', preferred);
  await expect.poll(() => page.locator('.work').evaluate(el => el.clientWidth)).toBeGreaterThanOrEqual(360);
  const title = (await page.locator('.work > header h1').boundingBox())!;
  const picker = (await page.locator('.work > header .workspace-chip').boundingBox())!;
  expect(title.width).toBeGreaterThan(0);
  expect(title.x + title.width).toBeLessThanOrEqual(picker.x);
  for (const element of ['.work > header', '.controls', '.runtime-chip']) {
    expect(await page.locator(element).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await page.getByRole('button', { name: 'Close notes' }).click();
  await expect(sidebar).toHaveAttribute('aria-valuenow', preferred);
});

test('Notes preview wraps long code by default and remembers the choice without editing the note', async ({ page, harness, message }) => {
  await openWorkspace(page, harness);
  await message.fill('/new-note');
  await page.getByRole('option', { name: /\/new-note/ }).click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  const editor = notes.getByRole('textbox', { name: 'Note', exact: true });
  const body = '# Example\n\n```sh\n  echo ' + 'abcdef'.repeat(30) + '\n```';
  await editor.fill(body);
  await notes.getByRole('button', { name: 'Preview' }).click();
  const wrap = notes.getByRole('button', { name: 'Wrap code lines' });
  const code = notes.locator('pre');
  const overflows = () => code.evaluate(pre => pre.scrollWidth > pre.clientWidth);
  await expect(wrap).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(overflows).toBe(false);
  await wrap.click();
  await expect.poll(overflows).toBe(true);
  await expect(notes.getByText('Saved', { exact: true })).toBeVisible();
  await page.reload();
  await expect(wrap).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(overflows).toBe(true);
  await wrap.press('Space');
  await expect.poll(overflows).toBe(false);
  await notes.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(wrap).toHaveCount(0);
  await expect(editor).toHaveValue(body);
});

test('quotes selected Markdown above the draft without sending or dropping attachments', async ({ page, harness, message }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await openWorkspace(page, harness);
  await send(page, 'Use *this section*\n\nRun `pnpm build`.');
  const reply = page.locator('.transcript [data-message-id] .markdown');
  await expect(reply.locator('code')).toHaveText('pnpm build');
  await message.fill('Which files change?');
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Build notes')
  });
  const attachment = page.getByRole('button', { name: 'Remove notes.txt' });
  await expect(attachment).toBeVisible();
  await reply.scrollIntoViewIfNeeded();
  await reply.evaluate(node => document.getSelection()!.selectAllChildren(node));
  const quote = page.getByRole('button', { name: 'Quote', exact: true });
  await expect(quote).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Save note', exact: true })).toBeInViewport({ ratio: 1 });
  const overlap = await quote.evaluate(button => {
    const text = getSelection()!.getRangeAt(0).getBoundingClientRect();
    const bar = button.getBoundingClientRect();
    return bar.bottom > text.top && bar.top < text.bottom;
  });
  expect(overlap).toBe(false);
  await quote.click();
  await expect(message).toBeFocused();
  await expect(message).toHaveValue('> Local echo: Use _this section_\n>\n> Run `pnpm build`.\n\nWhich files change?');
  await expect(attachment).toBeVisible();
  await expect(quote).toHaveCount(0);
  await expect(page.locator('.transcript article.user')).toHaveCount(1);
});

test('restores Quote on return to a selection and discards the previous quote immediately', async ({ page, harness, message }) => {
  await openWorkspace(page, harness);
  await send(page, Array.from({ length: 60 }, (_, i) => 'Paragraph ' + i).join('\n\n'));
  const paragraphs = page.locator('.transcript article .markdown p');
  await expect(paragraphs).toHaveCount(60);
  const selected = paragraphs.nth(30);
  await selected.scrollIntoViewIfNeeded();
  await selected.evaluate(node => getSelection()!.selectAllChildren(node));
  const quote = page.getByRole('button', { name: 'Quote', exact: true });
  await expect(quote).toBeVisible();
  await selected.evaluate(node => {
    const pane = node.closest('.transcript')!;
    pane.scrollTop += node.getBoundingClientRect().top - pane.getBoundingClientRect().bottom - 10;
  });
  await expect(quote).toBeHidden();
  await selected.scrollIntoViewIfNeeded();
  await expect(quote).toBeVisible();
  await paragraphs.nth(31).evaluate(node => {
    getSelection()!.selectAllChildren(node);
    document.dispatchEvent(new Event('selectionchange'));
    document.querySelector<HTMLButtonElement>('.save-clip button')?.click();
  });
  await quote.click();
  await expect(message).toHaveValue('> Paragraph 31\n\n');
});

test('saves one note on retry after a lost response and scrolling the selection out of view', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  await send(page, 'Example\n\n```text\nwide ' + 'x'.repeat(450) + '\n```');
  const endpoint = harness.url + '/api/v1/extensions/shade/notes';
  await page.route(endpoint, async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  const code = page.locator('.transcript .markdown pre');
  await code.scrollIntoViewIfNeeded();
  await code.locator('code').evaluate(n => getSelection()!.setBaseAndExtent(n.firstChild!, 0, n.firstChild!, 4));
  const save = page.getByRole('button', { name: 'Save note', exact: true });
  await save.click();
  await expect(page.locator('.save-clip [role=alert]')).toBeVisible();
  await code.evaluate(n => n.scrollLeft = n.scrollWidth);
  await expect(save).toBeHidden();
  await code.evaluate(n => n.scrollLeft = 0);
  await save.click();
  await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue('```text\nwide\n```');
  expect((await (await page.request.get(endpoint)).json()).total).toBe(1);
});

test('saving a selection preserves tables, code and the link to the source message', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  const text = 'Remember this\n\n| Step | Command |\n| --- | --- |\n| Test | `pnpm test` |\n\n```bash\npnpm build  # Build the UI\n```';
  await send(page, text);
  const reply = page.locator('.transcript [data-message-id] .markdown');
  await expect(reply.locator('.code-comment')).toHaveText('# Build the UI');
  const source = await reply.evaluate(node => {
    const selection = document.getSelection()!;
    selection.selectAllChildren(node);
    return location.href + '#message-' + node.closest('article')!.dataset.messageId;
  });
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  await expect(notes.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue('Local echo: ' + text);
  await expect(notes.getByRole('link')).toHaveAttribute('href', source);
});

test.describe('when the host opts out of Notes', () => {
  test.use({ extensions: 'disabled = ["shade"]' });
  test('keeps Shade appearance and home without Notes actions or requests', async ({ page, harness, message }) => {
    const requests: string[] = [];
    page.on('request', request => {
      if (request.url().includes('/extensions/shade/')) requests.push(request.url());
    });
    await openWorkspace(page, harness);
    const features = page.getByRole('button', { name: 'Enabled features' });
    await expect(features).toHaveText(/\d+ server/);
    await expect(page.getByRole('button', { name: 'Notes', exact: true })).toHaveCount(0);
    await message.fill('/notes');
    await expect(page.getByRole('listbox', { name: 'Slash commands' })).toHaveCount(0);
    await message.clear();
    await message.press('Control+k');
    await page.getByRole('combobox', { name: /Search chats/ }).fill('notes');
    await expect(page.getByText('No matches', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await send(page, 'Still works');
    await expect(page.locator('.transcript .markdown p')).toHaveText('Local echo: Still works');
    expect(requests).toEqual([]);
    expect((await page.request.get(harness.url + '/api/v1/extensions/shade/notes')).status()).toBe(404);
  });
});
