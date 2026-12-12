import type { Page } from '@playwright/test';
import type { ConversationSnapshot } from '@pipal/core/contracts';

export async function signIn(page: Page, token: string) {
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Open workspace' }).click();
}

export async function openWorkspace(page: Page, { url, token }: { url: string; token: string }) {
  await page.goto(url);
  await signIn(page, token);
}

export async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

export function streamSnapshot(page: Page, snapshot: ConversationSnapshot) {
  return page.route('**/conversations/' + snapshot.id + '/events?delta=1', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 100\nevent: snapshot\ndata: ' + JSON.stringify({ version: 1, snapshot }) + '\n\n'
  }));
}
