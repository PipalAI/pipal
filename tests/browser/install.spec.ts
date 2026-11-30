import { expect, test } from '@playwright/test';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

test('discovers the installable workspace from a chat link and retries an offline launch', async ({ page, context }) => {
  await withBrowserHost({}, async ({ url }) => {
    // A workspace may sit behind a cookie-authenticated access gateway.
    await context.addCookies([{ name: 'gateway', value: 'signed-in', url, httpOnly: true }]);
    await page.route(url + 'manifest.webmanifest', async route => {
      if (await route.request().headerValue('cookie') === 'gateway=signed-in') return route.continue();
      await route.fulfill({ status: 401, body: 'Sign in to the gateway.' });
    });
    await page.goto(url + 'chats/new');
    const session = await context.newCDPSession(page);
    const { manifest, errors } = await session.send('Page.getAppManifest');
    expect(errors).toEqual([]);
    expect(manifest).toMatchObject({ name: 'Pipal', display: 'kStandalone', id: url, scope: url, startUrl: url });

    const sizes = await page.evaluate(async icons => Promise.all(icons.map(async icon => {
      const image = new Image();
      image.src = icon.url;
      await image.decode();
      return `${image.naturalWidth}x${image.naturalHeight}`;
    })), manifest.icons ?? []);
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
    expect(sizes).toEqual(manifest.icons?.map(icon => icon.sizes));

    expect(await page.evaluate(async () => (await navigator.serviceWorker.ready).scope)).toBe(url);
    await context.setOffline(true);
    const launch = await page.goto(url);
    expect(launch?.status()).toBe(503);
    await expect(page.getByRole('heading', { name: "Can't reach Pipal" })).toBeVisible();
    await context.setOffline(false);
    await page.getByRole('link', { name: 'Try again' }).click();
    await expect(page.getByLabel('Access token')).toBeVisible();
  });
});
