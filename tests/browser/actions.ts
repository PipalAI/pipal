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

// Leave the first conversation stream open after its baseline but suppress its updates.
export function silenceFirstStream(page: Page) {
  return page.addInitScript(() => {
    let first = true;
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (first) this.addEventListener('delta', event => event.stopImmediatePropagation());
        first = false;
      }
    };
  });
}

export function streamSnapshot(page: Page, snapshot: ConversationSnapshot) {
  return page.route('**/conversations/' + snapshot.id + '/events?delta=1', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 100\nevent: snapshot\ndata: ' + JSON.stringify({ version: 1, snapshot }) + '\n\n'
  }));
}

export async function captureClipboard(page: Page) {
  let copied: string | undefined;
  await page.exposeFunction('captureCopy', (value: string) => { copied = value; });
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { value: Reflect.get(window, 'captureCopy') });
  });
  return () => copied;
}
