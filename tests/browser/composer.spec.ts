import { expect, type Page } from '@playwright/test';
import { test, type Harness } from './harness.ts';

async function openIdleChat(page: Page, harness: Harness) {
  const api = harness.url + '/api/v1';
  const headers = { Origin: harness.origin };
  await expect(await page.request.post(api + '/session', { headers, data: { token: harness.token } })).toBeOK();
  const created = await page.request.post(api + '/conversations', { headers, data: { title: 'Reports' } });
  await expect(created).toBeOK();
  const { id } = await created.json();
  await page.goto(harness.url + '/chats/' + id);
  await expect(page.locator('main footer .connection-status')).toHaveText('Connected · idle');
  return api + '/conversations/' + id;
}

test('Enter preserves archive prefixes and keeps routines active until /archive is complete', async ({ page, harness, message, isMobile }) => {
  const chat = await openIdleChat(page, harness);
  const routines = chat + '/routines';
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
  await expect(await page.request.post(routines, { headers: { Origin: harness.origin }, data: {
    name: 'Report', prompt: 'Report', schedule: { kind: 'once', localTime: tomorrow, timezone: 'UTC' }
  }})).toBeOK();

  const archive = page.getByRole('option', { name: /Archive conversation/ });
  for (const prefix of ['/', '/a']) {
    await message.fill(prefix);
    await expect(archive).toBeVisible();
    if (prefix === '/a' && !isMobile) await archive.hover();
    await message.press('Enter');
    await expect(archive).toBeHidden();
    await expect(message).toHaveValue(prefix);
    await expect(message).toBeFocused();
  }
  expect(await (await page.request.get(chat)).json()).toMatchObject({ archived: false, messages: [] });
  expect(await (await page.request.get(routines)).json()).toMatchObject([{ state: 'active' }]);

  await message.pressSequentially('rchive');
  await message.press('Enter');
  await expect(message).toBeDisabled();
  expect(await (await page.request.get(routines)).json()).toMatchObject([{ state: 'paused' }]);
});

test('Enter runs an ordinary suggestion and explicit selection still archives', async ({ page, harness, message, isMobile }) => {
  await openIdleChat(page, harness);
  await message.fill('/ses');
  await message.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Session info' })).toBeVisible();
  await page.keyboard.press('Escape');

  await message.fill('/a');
  await message.press('Tab');
  await expect(message).toHaveValue('/archive');

  await message.fill('/');
  const archive = page.getByRole('option', { name: /Archive conversation/ });
  await expect(archive).toHaveAttribute('aria-selected', 'false');
  if (isMobile) await archive.tap();
  else {
    await message.press('ArrowDown');
    await expect(archive).toHaveAttribute('aria-selected', 'true');
    await message.press('Enter');
  }
  await expect(message).toBeDisabled();
});
