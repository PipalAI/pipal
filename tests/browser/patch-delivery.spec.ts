import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { loadWorkspaceLocations } from '../../packages/server/src/workspace-locations.ts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

const exec = promisify(execFile);

test('downloads a usable patch and resumes verification in the same checkout after the turn budget runs low', async ({ page }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform) || !process.getuid?.(), 'Local workspaces require an unprivileged Linux or macOS account.');
  const root = await mkdtemp(join(tmpdir(), 'pipal-patch-delivery-'));
  const checkout = join(root, 'projects', 'pipal-scratch');
  const clean = join(root, 'clean');
  try {
    await mkdir(checkout, { recursive: true });
    await mkdir(clean);
    await writeFile(join(checkout, 'greet.txt'), 'Helo\n');
    await exec('git', ['init', '--quiet'], { cwd: checkout });
    await exec('git', ['add', '--', 'greet.txt'], { cwd: checkout });
    await exec('git', ['checkout-index', '--all', '--prefix=' + clean + '/'], { cwd: checkout });

    const extensions = ['pipal.coding', 'pipal.bash'];
    const profile = { id: 'developer', name: 'Developer', instructions: '', extensions };
    const workspace = await loadWorkspaceLocations({ dataDir: root, enabledExtensions: extensions }, [profile]);
    await workspace.workspaceApproval.locations.save({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
    const calls = [
      fauxToolCall('edit', { path: 'greet.txt', edits: [{ oldText: 'Helo', newText: 'Hello' }] }),
      fauxToolCall('bash', { command: 'git diff -- greet.txt > greeting.patch' }),
      fauxToolCall('publish_file', { path: 'greeting.patch' }),
      fauxToolCall('bash', { command: 'test -x ./missing-linter' })
    ];
    await withBrowserHost({ ...workspace, maxTurns: 5, mockResponse: ctx => {
      const results = ctx.messages.filter(m => m.role === 'toolResult');
      if (ctx.messages.filter(m => m.role === 'user').length === 2) {
        const last = ctx.messages.at(-1);
        if (last?.role === 'toolResult') {
          expect(last.isError).toBeFalsy();
          return fauxAssistantMessage('Verified the edited greeting in the same checkout.');
        }
        return fauxAssistantMessage(fauxToolCall('bash', { command: 'grep -Fx Hello greet.txt' }), { stopReason: 'toolUse' });
      }
      const call = calls[results.length];
      if (call) return fauxAssistantMessage(call, { stopReason: 'toolUse' });
      expect(results.map(result => Boolean(result.isError))).toEqual([false, false, false, true]);
      return fauxAssistantMessage('The patch is attached. The lint check could not run because the linter is missing.');
    } }, async ({ url, token }) => {
      await page.goto(url);
      await page.getByLabel('Access token').fill(token);
      await page.getByRole('button', { name: 'Open workspace' }).click();
      await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
      const created = await page.request.post(url + 'api/v1/conversations', {
        headers: { Origin: new URL(url).origin }, data: { profile: 'developer', location: 'local', project: 'pipal-scratch', yolo: true }
      });
      await expect(created).toBeOK();
      const { id } = await created.json();
      await page.goto(url + 'chats/' + id);
      await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Fix the typo and give me the Git patch.');
      await page.getByRole('button', { name: 'Send' }).click();
      await expect(page.getByText('The patch is attached. The lint check could not run because the linter is missing.')).toBeVisible();
      await page.reload();
      const downloaded = page.waitForEvent('download');
      await page.getByRole('link', { name: /download/i }).click();
      const download = await downloaded;
      expect(download.suggestedFilename()).toBe('greeting.patch');
      const patch = join(root, download.suggestedFilename());
      await download.saveAs(patch);
      await exec('git', ['apply', '--check', patch], { cwd: clean });
      await exec('git', ['apply', patch], { cwd: clean });
      expect(await readFile(join(clean, 'greet.txt'), 'utf8')).toBe('Hello\n');

      await page.getByRole('button', { name: 'Resume response' }).click();
      await expect(page.getByText('Verified the edited greeting in the same checkout.')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Resume response' })).toHaveCount(0);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
