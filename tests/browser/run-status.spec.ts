import { expect, test, type Page } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai/utils/transcript';
import { configure, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

async function startChat(page: Page, url: string, token: string) {
  await page.goto(url);
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Open workspace' }).click();
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Continue.');
  await page.getByRole('button', { name: 'Send' }).click();
}

for (const mode of ['blocking', 'background']) {
  test(`restores ${mode} summary activity on reload and clears it when the task ends`, async ({ page }) => {
    const blocking = mode === 'blocking';
    const setup = defineExtension({ name: 'test.compaction', tools: [defineTool({
      name: 'prepare_summary', description: 'Set summary thresholds for this test.', parameters: obj({}),
      async execute(_args, api, ctx) {
        await api.commit(tx => configure(tx, api.conversationId, { compaction: {
          keepRecentTokens: 1, reserveTokens: blocking ? 128000 : 16384, backgroundTokens: 128000
        } }), ctx);
        return {};
      }
    })] });
    const release = Promise.withResolvers<void>();
    await withBrowserHost({
      extensions: [setup], profiles: [{ id: 'chat', name: 'Chat', instructions: '', extensions: [setup.name] }],
      mockResponse: async ctx => {
        if (getCurrentSystemPrompt(ctx.messages).includes('context summarization assistant')) {
          await release.promise;
          return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401: private-provider-diagnostic' });
        }
        return ctx.messages.some(msg => msg.role === 'toolResult') ? fauxAssistantMessage('Here is the answer.')
          : fauxAssistantMessage(fauxToolCall('prepare_summary', {}), { stopReason: 'toolUse' });
      }
    }, async ({ url, token }) => {
      try {
        await startChat(page, url, token);
        const activity = page.getByText(blocking ? 'Summarizing earlier messages…' : 'Summarizing earlier messages in the background…', { exact: true });
        await expect(activity).toBeVisible();
        await page.reload();
        await expect(activity).toBeVisible();
        if (blocking) {
          await expect(page.getByText('Waiting for response…')).toHaveCount(0);
          await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled();
        } else {
          await expect(page.getByText('Here is the answer.')).toBeVisible();
          await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Another request');
          await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();
        }
        release.resolve();
        await expect(activity).toHaveCount(0);
        if (blocking) await expect(page.getByRole('alert')).toHaveText('Earlier messages could not be summarized.');
        else await expect(page.getByRole('alert')).toHaveCount(0);
        await page.getByRole('button', { name: /^Context window,/ }).click();
        const panel = page.getByRole('dialog', { name: 'Context window' });
        await expect(panel.getByText('Last compaction failure')).toBeVisible();
        await expect(panel.getByText(/The provider rejected the credentials/)).toBeVisible();
        await expect(page.getByText(/private-provider-diagnostic/)).toHaveCount(0);
      } finally { release.resolve(); }
    });
  });
}

test('shows the scheduled provider retry and clears it while the next attempt is running', async ({ page }) => {
  const fail = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  await withBrowserHost({ mockResponse: async () => {
    if (++calls === 1) {
      await fail.promise;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429: private-provider-diagnostic' });
    }
    await finish.promise;
    return fauxAssistantMessage('Recovered.');
  } }, async ({ url, token }) => {
    try {
      await startChat(page, url, token);
      await expect(page.getByText('Waiting for response…')).toBeVisible();
      const retry = page.getByRole('status').filter({ hasText: 'Retrying the model request at' });
      const backoff = expect(retry).toContainText('(attempt 2). The provider received too many requests.');
      fail.resolve();
      await backoff;
      await expect(retry).toHaveCount(0);
      await expect(page.getByText('Waiting for response…')).toBeVisible();
      finish.resolve();
      await expect(page.getByText('Recovered.', { exact: true })).toBeVisible();
      await expect(page.getByText(/private-provider-diagnostic/)).toHaveCount(0);
    } finally { fail.resolve(); finish.resolve(); }
  });
});
