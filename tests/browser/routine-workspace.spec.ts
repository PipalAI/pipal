import { expect, test } from '@playwright/test';
import { defineExtension } from '@earendil-works/pi-durable';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { openWorkspace } from './actions.ts';

test('pauses routine polling while hidden and ignores a late 401 on return', async ({ page, isMobile }) => {
  await withBrowserHost({}, async host => {
    const now = Date.now();
    await page.clock.install({ time: now - 60_000 });
    await page.clock.pauseAt(now);
    await openWorkspace(page, host);
    const visibility = (state: DocumentVisibilityState) => page.evaluate(value => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
    // Count fetches synchronously and let the second read finish even if the browser cancels it.
    const reads = await page.evaluateHandle(() => {
      const original = window.fetch;
      const requests: Request[] = [];
      window.fetch = async (...args) => {
        if (!String(args[0]).endsWith('/api/v1/routines')) return original(...args);
        requests.push(new Request(...args));
        if (requests.length !== 2) return Response.json([]);
        await new Promise(resolve => setTimeout(resolve, 1000));
        return Response.json({}, { status: 401 });
      };
      return requests;
    });
    const count = () => reads.evaluate(requests => requests.length);
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'All routines', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'All routines' });
    await expect(dialog.getByText(/No routines yet/)).toBeVisible();
    await visibility('hidden');
    await page.clock.fastForward(60_000);
    expect(await count()).toBe(1);
    await visibility('visible');
    expect(await count()).toBe(2);
    await visibility('hidden');
    expect(await reads.evaluate(requests => requests[1].signal.aborted)).toBe(true);
    await visibility('visible');
    await page.clock.fastForward(1000);
    expect(await count()).toBe(3);
    await expect(dialog.getByText(/No routines yet/)).toBeVisible();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await page.clock.fastForward(29_000);
    expect(await count()).toBe(4);
  });
});

test('rejects a scheduled draft after a workspace switch and keeps the input for explicit review', async ({ page }) => {
  const extension = defineExtension({ name: 'test.workspace' });
  await withBrowserHost({
    extensions: [extension], workspaceApproval: { scope: 'fixture', extensions: [extension.name], locations: {
      settings: () => ({ revision: 0, enabled: ['docker'], defaultLocation: null, locations: [{ id: 'docker' }] }),
      binding: () => ({ scope: 'docker' }),
      save: async () => { throw new Error('Unexpected settings write.'); }
    } }
  }, async host => {
    const api = host.url + 'api/v1';
    const headers = { Origin: new URL(host.url).origin };
    await expect(await page.request.post(api + '/session', { headers, data: { token: host.token } })).toBeOK();
    const { id } = await (await page.request.post(api + '/conversations', { headers, data: { location: 'none' } })).json();
    const chat = api + '/conversations/' + id;
    await page.goto(host.url + 'chats/' + id);
    const dialog = page.getByRole('dialog');
    const name = dialog.getByLabel('Name', { exact: true });
    const prompt = dialog.getByLabel('Prompt', { exact: true });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('Check the report');
    await message.press('Control+k');
    await page.getByRole('combobox').fill('schedule');
    await page.getByRole('option', { name: 'Schedule message /schedule', exact: true }).click();
    await expect(prompt).toHaveValue('Check the report');
    await name.fill('Report');

    // A second session switches the workspace. Wait for the editor's tab to receive the change before saving.
    await expect(await page.request.patch(chat, { headers, data: { location: 'docker', workspaceRevision: 0 } })).toBeOK();
    await expect(page.getByText('Workspace changed from No workspace to Docker.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Schedule message' }).click();
    await expect(dialog.getByRole('alert')).toContainText('The workspace changed');
    await expect(prompt).toHaveValue('Check the report');
    expect(await (await page.request.get(chat + '/routines')).json()).toEqual([]);

    await dialog.getByRole('button', { name: 'Use Docker' }).click();
    await expect(name).toHaveValue('Report');
    await expect(prompt).toHaveValue('Check the report');
    expect(await (await page.request.get(chat + '/routines')).json()).toEqual([]);
    const fresh = page.waitForRequest(req => req.method() === 'POST' && req.url() === chat + '/routines');
    await dialog.getByRole('button', { name: 'Schedule message' }).click();
    expect((await fresh).postDataJSON()).toMatchObject({ workspaceRevision: 1 });
    await expect(dialog.getByText('Workspace · Docker')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close routines' }).click();
    await expect(message).toHaveValue('');
  });
});
