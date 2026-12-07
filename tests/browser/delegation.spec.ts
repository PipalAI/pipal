import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

test('runs two tasks without a workspace while the parent continues, and cancels only the chosen task', async ({ page }) => {
  const started = new Set<string>();
  const release = Promise.withResolvers<void>();
  const extension = defineExtension({ name: 'test.parallel', tools: [defineTool({
    name: 'research', description: 'Research a topic in the fixture.', parameters: obj({ topic: str() }),
    async execute({ topic }, _api, ctx) {
      started.add(topic);
      await Promise.race([release.promise, new Promise<void>(resolve => {
        if (ctx.abortSignal?.aborted) resolve();
        else ctx.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
      })]);
      return { output: [{ type: 'text', text: topic + ' researched.' }] };
    }
  })] });
  try {
    await withBrowserHost({ extensions: [extension], maxConcurrentRuns: 3, mockResponse: ctx => {
      const task = contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '').replace(/^<pipal_request_time>[\s\S]*?<\/pipal_request_time>\s*/, '');
      const answered = ctx.messages.at(-1)?.role === 'toolResult';
      if (task === 'Compare pricing' || task === 'Check availability') {
        return answered ? fauxAssistantMessage(task + ' is finished.')
          : fauxAssistantMessage(fauxToolCall('research', { topic: task }), { stopReason: 'toolUse' });
      }
      return answered ? fauxAssistantMessage('I can keep working while both tasks run.')
        : fauxAssistantMessage([
          fauxToolCall('delegate', { task: 'Compare pricing' }),
          fauxToolCall('delegate', { task: 'Check availability' })
        ], { stopReason: 'toolUse' });
    } }, async ({ url, token }) => {
      await page.goto(url);
      await page.getByLabel('Access token').fill(token);
      await page.getByRole('button', { name: 'Open workspace' }).click();
      await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Research both options.');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.getByText('I can keep working while both tasks run.', { exact: true })).toBeVisible();
      await expect.poll(() => started.size).toBe(2);
      const first = page.getByRole('button', { name: /Compare pricing transcript/ });
      const second = page.getByRole('button', { name: /Check availability transcript/ });
      await expect(first).toContainText('running');
      await expect(second).toContainText('running');
      await expect(page.locator('.delegation')).toHaveCount(2);
      await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEnabled();
      await page.reload();
      await expect(first).toContainText('running');
      await expect(second).toContainText('running');
      await page.getByRole('button', { name: 'Cancel task: Compare pricing', exact: true }).click();
      await expect(first).toContainText('stopped');
      await expect(second).toContainText('running');
      await expect(page.getByRole('button', { name: 'Cancel task: Compare pricing', exact: true })).toHaveCount(0);
      release.resolve();
      await expect(second).toContainText('completed');
      await second.click();
      const transcript = page.getByRole('region', { name: 'Check availability transcript' });
      await expect(transcript.getByText('Check availability is finished.', { exact: true })).toBeVisible();
      await expect(page.locator('.delegation')).toHaveCount(2);
    });
  } finally { release.resolve(); }
});
