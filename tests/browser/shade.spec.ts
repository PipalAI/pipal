import { expect } from '@playwright/test';
import { openWorkspace, send } from './actions.ts';
import { test } from './harness.ts';

test('Shade follows the system palette and restores saved choices after a browser opt-out', async ({ page, harness, isMobile, message }) => {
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
  await expect(root).toHaveAttribute('data-mode', 'system');
  await expect(root).toHaveAttribute('data-dark-theme', 'shade-everforest');
  await expect(root).toHaveAttribute('data-light-theme', 'shade-catppuccin-latte');
  await expect(root).toHaveAttribute('data-palette', isMobile ? 'shade-everforest' : 'shade-catppuccin-latte');
  await expect(root).toHaveCSS('background-color', isMobile ? 'rgb(45, 53, 59)' : 'rgb(239, 241, 245)');
  await expect(root).toHaveAttribute('data-shade-font', 'system');
  await expect(root).not.toHaveAttribute('data-shade-size');
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  const appearance = page.getByRole('dialog', { name: 'Appearance' });
  const palette = (name: string) => appearance.getByRole('radio', { name, exact: true });
  await expect(palette('Pipal')).toHaveCount(0);
  await expect(palette('Everforest')).toBeChecked();
  await expect(palette('Catppuccin Latte')).toBeChecked();
  await expect(palette('Tokyo Night')).toBeVisible();
  await expect(palette('Flexoki Light')).toBeVisible();
  await palette('Kanagawa').check();
  await appearance.getByText('Shade preferences').click();
  await appearance.getByRole('combobox', { name: 'Font', exact: true }).selectOption('jetbrains');
  const showHome = appearance.getByRole('checkbox', { name: 'Show Shade home panel' });
  await showHome.uncheck();
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible();
  await expect(notes).toBeVisible();
  await showHome.check();
  await expect(home).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(root).toHaveAttribute('data-palette', 'shade-kanagawa');
  await expect(root).toHaveAttribute('data-shade-font', 'jetbrains');

  requests.length = 0;
  await toggle(false);
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible();
  await expect(home).toHaveCount(0);
  await expect(notes).toHaveCount(0);
  await expect(root).not.toHaveAttribute('data-palette');
  await expect(root).not.toHaveAttribute('data-shade-font');
  await expect(palettes).toHaveCount(0);
  await message.fill('/shade');
  await expect(page.getByRole('listbox', { name: 'Slash commands' })).toHaveCount(0);
  expect(requests).toEqual([]);
  await message.clear();
  await toggle(true);
  await expect(home).toBeVisible();
  await expect(notes).toBeVisible();
  await expect(root).toHaveAttribute('data-palette', 'shade-kanagawa');
  await expect(root).toHaveAttribute('data-shade-font', 'jetbrains');
});

test('retired Pipal palette selections fall back per scheme without resetting preferences', async ({ page, harness }) => {
  await page.goto(harness.url);
  await page.evaluate(() => localStorage.setItem('pipal.appearance', JSON.stringify({
    darkTheme: 'pipal', lightTheme: 'shade-flexoki-light', mode: 'dark', corners: 'rounded'
  })));
  await page.reload();
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-palette', 'shade-everforest');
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
  await editor.fill('# Packing list\n- [ ] Check **tickets**\n- [x] Bring passport');
  await notes.getByRole('button', { name: 'Preview' }).click();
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
  await notes.getByRole('button', { name: 'Insert into message' }).click();
  if (isMobile) await expect(notes).toBeHidden();
  await expect(message).toHaveValue('Review this\n\n# Packing list\n- [x] Check **tickets**\n- [ ] Bring passport');
  await expect(message).toBeFocused();
});

test('saving a selection preserves tables, code and the link to the source message', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  const text = 'Remember this\n\n| Step | Command |\n| --- | --- |\n| Test | `pnpm test` |\n\n```bash\npnpm build  # Build the UI\n```';
  await send(page, text);
  const reply = page.locator('.transcript .markdown');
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
  test.use({ disabledExtensions: ['shade'] });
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
