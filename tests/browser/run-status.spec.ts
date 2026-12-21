import { captureClipboard, openWorkspace, send, silenceFirstStream } from './actions.ts';
import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai/utils/transcript';
import { configure, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

test('a second tap on Stop cannot send the draft underneath it', async ({ page, isMobile }) => {
  await withBrowserHost({ mockResponse: () => fauxAssistantMessage('Working. '.repeat(800)) }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Explain this.');
    const stop = page.getByRole('button', { name: 'Stop response', exact: true });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await expect(stop).toBeVisible();
    await message.fill('Unsent draft');
    await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeEnabled();
    const box = (await stop.boundingBox())!;
    const x = box.x + box.width - 16, y = box.y + box.height / 2;
    const tap = () => isMobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
    await tap();
    const sendButton = page.getByRole('button', { name: 'Send', exact: true });
    await expect(sendButton).toBeEnabled();
    await tap();
    await expect(message).toHaveValue('Unsent draft');
    await expect(sendButton).toBeEnabled();
    expect((await sendButton.boundingBox())!.x).toBeGreaterThan(box.x + box.width);
  });
});

test('keeps steers across reload and removes one without interrupting the response', async ({ page, isMobile }) => {
  const release = Promise.withResolvers<void>();
  await withBrowserHost({ mockResponse: async ctx => {
    const input = contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '');
    if (input.includes('Make it shorter.')) return fauxAssistantMessage('Short answer.');
    await release.promise;
    return fauxAssistantMessage('Original answer.');
  } }, async host => {
    try {
      await openWorkspace(page, host);
      await send(page, 'Explain this.');
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      await message.fill('Make it shorter.');
      const steer = page.getByRole('button', { name: 'Steer', exact: true });
      await expect(steer).toBeInViewport({ ratio: 1 });
      if (isMobile) await steer.click();
      else await message.press('Enter');
      const queued = page.getByText(/Queued.*Make it shorter\./);
      await expect(queued).toBeVisible();
      await message.fill('Use bullets.');
      await steer.click();
      const extra = page.getByText(/Queued.*Use bullets\./);
      await expect(extra).toBeVisible();
      await expect(message).toHaveValue('');
      // The removal succeeds over HTTP even when updates stall after reload.
      await silenceFirstStream(page);
      await page.reload();
      await expect(extra).toBeVisible();
      await message.fill('Next draft');
      const copied = await captureClipboard(page);
      const copy = page.getByRole('button', { name: 'Copy queued message' }).last();
      await expect(copy).toHaveAccessibleDescription('Queued · Use bullets.');
      await copy.click();
      await expect.poll(copied).toBe('Use bullets.');
      await expect(message).toHaveValue('Next draft');
      await expect(page.getByRole('button', { name: 'Stop response' })).toHaveAccessibleDescription('Stopping discards queued messages.');
      await page.getByRole('button', { name: 'Remove queued message' }).last().click();
      await expect(extra).toHaveCount(0);
      await expect(message).toHaveValue('Next draft');
      await expect(queued).toBeVisible();
      await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeEnabled();
      // Touch devices can direct the click to Send after the pressed Steer button disappears.
      await steer.dispatchEvent('pointerdown');
      release.resolve();
      await expect(page.locator('.markdown')).toHaveText(['Original answer.', 'Short answer.']);
      await expect(page.getByText('Use bullets.', { exact: true })).toHaveCount(0);
      await expect(queued).toHaveCount(0);
      const submit = page.getByRole('button', { name: 'Send', exact: true });
      await expect(submit).toBeEnabled();
      await submit.dispatchEvent('click', { detail: 1 });
      await expect(message).toHaveValue('Next draft');
    } finally { release.resolve(); }
  });
});

test('marks an interrupted answer after a follow-up and reload', async ({ page }) => {
  let attempt = 0;
  await withBrowserHost({ mockResponse: () => ++attempt === 1
    ? fauxAssistantMessage('First words', { stopReason: 'error', errorMessage: 'Prompt is too long' })
    : fauxAssistantMessage('Complete answer.')
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Explain this.');
    await expect(page.locator('.markdown')).toHaveText('First words');
    await send(page, 'Try again.');
    await expect(page.getByText('Complete answer.')).toBeVisible();
    await page.reload();
    const replies = page.locator('article:not(.user)');
    await expect(replies.locator('.markdown')).toHaveText(['First words', 'Complete answer.']);
    await expect(replies.first().getByText('Response incomplete.')).toBeVisible();
    await expect(replies.last().getByText('Response incomplete.')).toHaveCount(0);
  });
});

test('labels calls skipped at the model output limit after a reload', async ({ page }) => {
  let runs = 0, replies = 0;
  const check = defineExtension({ name: 'test.check', tools: [defineTool({
    name: 'check', description: 'Check the result.', parameters: obj({}),
    async execute() { runs++; return {}; }
  })] });
  await withBrowserHost({
    extensions: [check], agent: { instructions: '' },
    mockResponse: () => ++replies === 1
      ? fauxAssistantMessage([fauxToolCall('check', {}), fauxToolCall('check', {})], { stopReason: 'length' })
      : fauxAssistantMessage('Continued.')
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Check both.');
    const notice = page.getByText('The model reached its output limit.');
    await expect(notice).toBeVisible();
    await page.reload();
    await expect(notice).toBeVisible();
    const group = page.locator('.tool-group > summary');
    await expect(group).toContainText('2 not run');
    await group.click();
    await expect(page.locator('.tool-activity .status')).toHaveText(['· not run', '· not run']);
    await expect(page.getByText(/reached its turn limit/)).toHaveCount(0);
    const resume = page.getByRole('button', { name: 'Resume response' });
    await resume.click();
    await expect(page.getByText('Continued.')).toBeVisible();
    await expect(resume).toHaveCount(0);
    await expect(group).toContainText('2 not run');
    expect(runs).toBe(0);
  });
});

for (const mode of ['blocking', 'background']) {
  test(`restores ${mode} summary activity on reload and clears it when the task ends`, async ({ page, isMobile }) => {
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
      extensions: [setup], agent: { instructions: '' },
      mockResponse: async ctx => {
        if (getCurrentSystemPrompt(ctx.messages).includes('context summarization assistant')) {
          await release.promise;
          return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401: private-provider-diagnostic' });
        }
        return ctx.messages.some(msg => msg.role === 'toolResult') ? fauxAssistantMessage('Here is the answer.')
          : fauxAssistantMessage(fauxToolCall('prepare_summary', {}), { stopReason: 'toolUse' });
      }
    }, async host => {
      try {
        await openWorkspace(page, host);
        await send(page, 'Continue.');
        const activity = page.getByText(blocking ? 'Summarizing earlier messages…' : 'Summarizing earlier messages in the background…', { exact: true });
        await expect(activity).toBeVisible();
        await page.reload();
        await expect(activity).toBeVisible();
        if (blocking) {
          await expect(page.getByText('Waiting for response…')).toHaveCount(0);
          await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeEnabled();
        } else {
          await expect(page.getByText('Here is the answer.')).toBeVisible();
          await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Another request');
          await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();
        }
        release.resolve();
        await expect(activity).toHaveCount(0);
        if (blocking) await expect(page.getByRole('alert')).toHaveText('Earlier messages could not be summarized.');
        else await expect(page.getByRole('alert')).toHaveCount(0);
        await page.setViewportSize(isMobile ? { width: 690, height: 280 } : { width: 930, height: 360 });
        await page.getByRole('button', { name: /^Context window,/ }).click();
        const panel = page.getByRole('dialog', { name: 'Context window' });
        await expect(panel).toBeInViewport({ ratio: 1 });
        await expect(panel.getByRole('button', { name: 'Close context window' })).toBeInViewport({ ratio: 1 });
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
  } }, async host => {
    try {
      await openWorkspace(page, host);
      await send(page, 'Continue.');
      await expect(page.getByText('Waiting for response…')).toBeVisible();
      const retry = page.getByRole('status').filter({ hasText: 'Retrying the model request' });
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
