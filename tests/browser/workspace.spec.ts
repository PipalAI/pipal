import { openWorkspace, send, silenceFirstStream, streamSnapshot } from './actions.ts';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { lastMessage } from '../faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { RuntimeError, type WorkspaceBinding, type WorkspaceLocations } from '@pipal/core';
import type { ConversationSnapshot, WorkspaceLocation, WorkspaceSettings } from '@pipal/core/contracts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { manualClock } from '../manual-clock.ts';

function workspaceTools() {
  let executions = 0;
  const extension = defineExtension({ name: 'test.workspace', tools: [defineTool({
    name: 'bash', description: 'Run a test command.', parameters: obj({ command: str() }),
    replay: 'unsafe',
    async execute() { executions++; return {}; }
  })] });
  const agent = { model: 'faux/faux-1', instructions: '' };
  return { extension, agent, workspaceApproval: { scope: 'fixture', extensions: [extension.name] }, executions: () => executions };
}

test('shows the purpose and actual outcome of each Bash call during a run and after reload', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  const environment = new NodeExecutionEnv({ cwd: process.cwd() });
  const errorScript = 'console.error("Missing fixture dependency"); process.exitCode = 7';
  const command = 'node -e ' + JSON.stringify(errorScript);
  const extension = defineExtension({ name: 'test.milestones', tools: [defineTool({
    name: 'bash', description: 'Run the fixture commands.', parameters: obj({ command: str(), description: opt(str()) }),
    async execute(args, api, ctx) {
      const argv = args.command === 'node --version' ? ['--version'] : ['-e', errorScript];
      const result = await environment.exec([process.execPath, ...argv], { onOutput: text => api.output(text) }, ctx);
      if (!result.ok) throw new Error(result.error.message);
      const { exitCode } = result.value;
      if (exitCode === 0) await release.promise;
      return { isError: exitCode !== 0, diagnostics: [{
        severity: exitCode === 0 ? 'info' : 'error', code: 'exit_code', message: 'Project command exited with code ' + exitCode + '.'
      }] };
    }
  })] });
  await withBrowserHost({
    agent: { model: 'faux/faux-1', instructions: '' },
    extensions: [extension], workspaceApproval: { scope: 'fixture', extensions: [extension.name] },
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult' ? fauxAssistantMessage('Checks finished.')
      : fauxAssistantMessage([fauxToolCall('bash', { command: 'node --version', description: 'Check Node version' }),
        fauxToolCall('bash', { command })], { stopReason: 'toolUse' })
  }, async host => {
    const group = page.locator('.tool-group');
    const toggle = group.locator(':scope > summary');
    const rows = group.locator('.tool-activity');
    const first = rows.nth(0).locator(':scope > summary');
    const second = rows.nth(1).locator(':scope > summary');
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    try {
      await openWorkspace(page, host);
      await send(page, 'Run both checks.');
      await expect(approval.locator('pre')).toContainText('"command": "node --version"');
      await approve.click();
      await expect(group).not.toHaveAttribute('open');
      await expect(toggle).toContainText('1 running');
      await toggle.click();
      await expect(first).toContainText('Check Node version');
      await expect(first).toContainText('bash · running');
      await expect(rows.nth(0).locator(':scope > pre')).toContainText(process.version);
      await first.click();
      await expect(first).toContainText(process.version);
    } finally { release.resolve(); }

    await expect(approval.locator('pre')).toContainText(JSON.stringify(command));
    await approve.click();
    await expect(page.getByText('Checks finished.', { exact: true })).toBeVisible();
    await page.reload();
    await expect(toggle).toContainText('1 failed');
    await toggle.click();
    await expect(rows).toHaveCount(2);
    await expect(first).toContainText('Check Node version');
    await expect(first).toContainText(process.version);
    await expect(first).toContainText('bash · completed');
    await expect(second).toContainText(command); // Calls without a description keep the actual command.
    await expect(second).toContainText('bash · failed');
    await expect(rows.nth(1).locator(':scope > pre')).toContainText('exited with code 7');
    await second.click();
    await expect(second.locator('.preview')).toHaveText('Missing fixture dependency');
    await first.click();
    await rows.nth(0).getByText('Arguments', { exact: true }).click();
    await expect(rows.nth(0).locator('.arguments pre')).toContainText('"command": "node --version"');
  });
});

test('resumes a timed-out reply after reload and keeps the composer draft', async ({ page }) => {
  const clock = manualClock();
  await withBrowserHost({
    clock, runTimeoutMs: 120_000,
    mockResponse: ctx => fauxAssistantMessage(ctx.messages.filter(message => message.role === 'user').length === 1
      ? 'The patch begins here.\n' + 'patch line\n'.repeat(2000) : 'The rest of the patch.')
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Show the patch.');
    await expect(page.getByText('Pipal · generating', { exact: true })).toBeVisible();
    await clock.advance(210_000);
    await expect(page.getByRole('alert')).toHaveText('This response reached its time limit.');
    await page.reload();
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('An unsent follow-up');
    const resume = page.getByRole('button', { name: 'Resume response' });
    await page.route('**/conversations/*/resume', route => route.fulfill({ status: 503, json: { error: 'Temporarily unavailable.' } }), { times: 1 });
    await resume.click();
    await expect(page.getByRole('alert')).toHaveText('Temporarily unavailable.');
    await resume.click();
    await expect(page.getByText('The rest of the patch.', { exact: true })).toBeVisible();
    await expect(resume).toHaveCount(0);
    await expect(message).toHaveValue('An unsent follow-up');
  });
});

test('approves an isolated command and saves the per-chat YOLO setting', async ({ page }) => {
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], agent, workspaceApproval,
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Command finished.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' })
  }, async host => {
    await openWorkspace(page, host);
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    const notice = page.getByRole('status').filter({ hasText: /^Approval needed for bash\.$/ });
    await send(page, 'Check the directory.');
    await expect(approval).toContainText('"command": "pwd"');
    await expect(approval).not.toContainText('Pipal service user');
    await expect(notice).toBeAttached();
    expect(executions()).toBe(0);
    // A decision that fails to send stays with its card and can be sent again.
    await page.route('**/workspace-approvals/*', route => route.fulfill({ status: 503, json: { error: 'Decision not saved.' } }), { times: 1 });
    await approve.click();
    await expect(approval.getByRole('alert')).toHaveText('Decision not saved.');
    await expect(page.locator('main footer').getByRole('alert')).toHaveCount(0);
    expect(executions()).toBe(0);
    await approve.click();
    await expect(page.getByText('Command finished.', { exact: true })).toBeVisible();
    expect(executions()).toBe(1);
    await expect(notice).toHaveCount(0);
    const settings = page.getByRole('button', { name: /^Runtime settings/ });
    const badge = settings.getByText('YOLO', { exact: true });
    await expect(badge).toHaveCount(0);
    await settings.click();
    await page.getByLabel('Workspace approvals').selectOption('yolo');
    await expect(settings).toHaveAccessibleName(/YOLO/);
    await expect(badge).toBeVisible();
    await page.reload();
    await expect(settings).toHaveAccessibleName(/YOLO/);
    await expect(badge).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await send(page, 'Check again.');
    await expect(page.getByText('Command finished.', { exact: true })).toHaveCount(2);
    expect(executions()).toBe(2);
    await expect(approval).toHaveCount(0);

    const endpoint = page.url().replace('/chats/', '/api/v1/conversations/');
    const headers = { Origin: new URL(host.url).origin };
    await expect(await page.request.patch(endpoint, { headers, data: { yolo: false } })).toBeOK();
    await expect(badge).toHaveCount(0);
    await page.route(endpoint + '?summary=1', async route => {
      const response = await route.fetch();
      await expect(await page.request.patch(endpoint, { headers, data: { yolo: true } })).toBeOK();
      await expect(badge).toBeVisible();
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByRole('heading', { name: 'Check the directory.' }).dblclick();
    await page.getByRole('textbox', { name: 'Conversation title' }).fill('Check the working directory');
    await page.getByRole('textbox', { name: 'Conversation title' }).press('Enter');
    await expect(page.getByRole('textbox', { name: 'Conversation title' })).toHaveCount(0);
    await expect(badge).toBeVisible();
  });
});

test('flags hidden characters and content below the fold in an approval', async ({ page }) => {
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  const command = 'npm test \u202e\u2066; rm -rf ./src \u2069\u2066# cleanup\u2069\u202c' + '\u00a0'.repeat(1500) + '; rm -rf ./docs';
  await withBrowserHost({
    extensions: [extension], agent, workspaceApproval,
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Command denied.')
      : fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' })
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Run the tests.');
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const args = approval.locator('pre');
    await expect(approval.getByText('This request contains hidden or direction-changing characters, shown as \\u escapes. '
      + 'Review it carefully before approving.', { exact: true })).toBeVisible();
    const text = await args.textContent();
    expect(text).toMatch(/npm test \\u202e\\u2066; rm -rf \.\/src \\u2069\\u2066# cleanup\\u2069\\u202c(\\u00a0)+; rm -rf \.\/docs/i);
    expect(text).not.toMatch(/[\u00a0\u202a-\u202e\u2066-\u2069]/);
    const more = approval.getByText('More below. Scroll to review the whole request.');
    await expect(more).toBeVisible();
    await args.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(more).toHaveCount(0);
    await approval.getByRole('button', { name: 'Deny', exact: true }).click();
    await expect(page.getByText('Command denied.', { exact: true })).toBeVisible();
    expect(executions()).toBe(0);
  });
});

test('explains a stale approval and accepts a fresh decision when it asks again', async ({ page }) => {
  const { extension, agent, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], agent, workspaceApproval }, async host => {
    await openWorkspace(page, host);
    const created = await page.request.post(host.url + 'api/v1/conversations', { headers: { Origin: new URL(host.url).origin }, data: { title: 'Stale approval' } });
    await expect(created).toBeOK();
    const snapshot: ConversationSnapshot = await created.json();
    snapshot.status = 'running';
    snapshot.liveTools = [{ name: 'bash', status: 'sleeping', output: '',
      approval: { taskId: '7', park: 1, arguments: '{\n  "command": "pwd"\n}', stale: true } }];
    await streamSnapshot(page, snapshot);
    const decisions: unknown[] = [];
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    await page.route('**/workspace-approvals/7', async route => {
      const decision = route.request().postDataJSON();
      decisions.push(decision);
      if (decision.park === 1) {
        await first.promise;
        return route.fulfill({ status: 409, json: { error: 'Old decision failed.' } });
      }
      await second.promise;
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(host.url + 'chats/' + snapshot.id);
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    await expect(approval).toContainText('This request was made under a previous workspace configuration. Deny ends it. '
      + 'Approve asks again under the current workspace, if project access is still enabled.');
    await approve.click();
    await expect(approve).toBeDisabled();
    // Each decision names the park of the request on the card.
    await expect.poll(() => decisions).toEqual([{ allow: true, park: 1 }]);
    // The task asks again under the current workspace, on its next park.
    snapshot.liveTools[0].approval!.park = 2;
    delete snapshot.liveTools[0].approval!.stale;
    await expect(approval).not.toContainText('previous workspace configuration');
    await expect(approve).toBeEnabled();
    await approval.getByRole('button', { name: 'Deny', exact: true }).click();
    await expect.poll(() => decisions).toEqual([{ allow: true, park: 1 }, { allow: false, park: 2 }]);
    const failed = page.waitForResponse(response => response.url().endsWith('/workspace-approvals/7') && response.status() === 409);
    first.resolve();
    await (await failed).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(approval.getByRole('alert')).toHaveCount(0);
    await expect(approve).toBeDisabled();
    second.resolve();
  });
});

test('shows a delegated task approval in the sidebar and parent chat without opening its transcript', async ({ page, isMobile }) => {
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], workspaceApproval, agent,
    mockResponse: ctx => {
      const answered = lastMessage(ctx)?.role === 'toolResult';
      if (contentText(ctx.messages.find(message => message.role === 'user')?.content ?? '').replace(/^<pipal_request_time>[\s\S]*?<\/pipal_request_time>\s*/, '') === 'Check the directory.') {
        return answered ? fauxAssistantMessage('Command finished.') : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' });
      }
      return answered ? fauxAssistantMessage('Developer checked it.')
        : fauxAssistantMessage(fauxToolCall('delegate', { task: 'Check the directory.' }), { stopReason: 'toolUse' });
    }
  }, async host => {
    const streams = new Set<string>();
    page.on('request', request => { if (new URL(request.url()).pathname.endsWith('/events')) streams.add(new URL(request.url()).pathname); });
    await openWorkspace(page, host);
    await send(page, 'Ask Developer to check the directory.');
    const toggle = page.getByRole('button', { name: /^Check the directory. transcript/ });
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    await expect(toggle).toContainText('· waiting for approval');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect((await toggle.boundingBox())!.height).toBeLessThan(60);
    await expect(approval).toHaveCount(1);
    await expect(approval).toContainText('"command": "pwd"');
    await expect(page.getByRole('status').filter({ hasText: /^Check the directory. needs approval for bash\.$/ })).toBeAttached();
    // The request arrives with the parent chat's own stream.
    expect(streams.size).toBe(1);
    // The approval in the parent must recover even if only the child stream stays healthy.
    await silenceFirstStream(page);
    await page.goto(new URL('chats/new', host.url).href);
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    const waiting = page.getByRole('link', { name: /Ask Developer to check the directory.*Needs approval/ });
    await expect(waiting).toBeVisible();
    expect(streams.size).toBe(1);
    await waiting.click();
    await expect(approval).toBeVisible();
    await toggle.click();
    const transcript = page.getByRole('region', { name: 'Check the directory. transcript' });
    await expect(transcript.getByRole('region', { name: 'Workspace approval' })).toBeVisible();
    await expect(approval).toHaveCount(1);
    await expect(toggle).toContainText('· waiting for approval');
    await toggle.click();
    await expect(transcript).toHaveCount(0);
    await expect(approval).toHaveCount(1);
    expect(executions()).toBe(0);
    await approval.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByText('Developer checked it.', { exact: true })).toBeVisible();
    expect(executions()).toBe(1);
    await expect(toggle).toContainText('· completed');
    await expect(approval).toHaveCount(0);
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('/session');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const usage = page.getByRole('table', { name: 'Chat and delegated task usage' });
    await expect(usage.getByRole('rowheader')).toHaveText(['This chat', 'Delegated tasks (1)', 'Total']);
    await page.getByRole('button', { name: 'Close session info' }).click();
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await expect(waiting).toHaveCount(0);
  });
});

test('stopping the response leaves a delegated approval visible until the task is cancelled', async ({ page }) => {
  const { extension, agent, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], workspaceApproval, agent,
    mockResponse: ctx => {
      const last = lastMessage(ctx);
      if (last?.role === 'toolResult') {
        if (last.toolName !== 'delegate') return fauxAssistantMessage('Done.');
        const id = contentText(last.content).match(/Task (\d+)/)![1];
        return fauxAssistantMessage(fauxToolCall('wait_delegate', { id }), { stopReason: 'toolUse' });
      }
      const prompt = contentText(ctx.messages.find(message => message.role === 'user')?.content ?? '');
      return fauxAssistantMessage(prompt.endsWith('Check the directory.') ? fauxToolCall('bash', { command: 'pwd' })
        : fauxToolCall('delegate', { task: 'Check the directory.' }), { stopReason: 'toolUse' });
    }
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Ask a specialist to check the directory.');
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const status = page.getByRole('status').filter({ hasText: 'Response stopped' });
    await expect(approval).toBeVisible();
    await page.getByRole('button', { name: 'Stop response', exact: true }).click();
    await expect(status).toHaveText('Response stopped · 1 delegated task waiting for approval');
    await page.reload();
    await expect(status).toHaveText('Response stopped · 1 delegated task waiting for approval');
    await expect(approval).toBeVisible();
    await page.getByRole('button', { name: 'Cancel task: Check the directory.', exact: true }).click();
    await expect(status).toHaveText('Response stopped');
    await expect(approval).toHaveCount(0);
    expect(executions()).toBe(0);
  });
});

test('a delayed Cancel from one tab cannot stop the follow-up requested in another', async ({ page, context }) => {
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  settings.enabled = ['local'];
  settings.defaultLocation = 'local';
  let child = '';
  await withBrowserHost({
    ...options,
    mockResponse: ctx => {
      const last = lastMessage(ctx);
      if (last?.role === 'toolResult') {
        if (last.toolName === 'delegate') child = contentText(last.content).match(/Task (\d+)/)![1];
        return fauxAssistantMessage('Done.');
      }
      const text = last?.role === 'user' ? contentText(last.content) : '';
      const call = text.endsWith('First check') || text.endsWith('Second check') ? fauxToolCall('bash', { command: 'pwd' })
        : child ? fauxToolCall('continue_delegate', { id: child, task: 'Second check' })
        : fauxToolCall('delegate', { task: 'First check' });
      return fauxAssistantMessage(call, { stopReason: 'toolUse' });
    }
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Start.');
    await expect(page.getByRole('region', { name: 'Workspace approval' })).toContainText('Pipal service user');
    const other = await context.newPage();
    await other.goto(page.url());
    const release = Promise.withResolvers<void>();
    const cancel = '**/delegations/*/cancel';
    await page.route(cancel, async route => { await release.promise; await route.continue(); }, { times: 1 });
    const first = page.getByRole('button', { name: 'Cancel task: First check' });
    const second = page.getByRole('button', { name: 'Cancel task: Second check' });
    try {
      await first.click();
      await expect(first).toBeDisabled();
      await other.getByRole('button', { name: 'Deny', exact: true }).click();
      await expect(other.getByRole('button', { name: /^First check transcript/ })).toContainText('completed');
      await send(other, 'Continue.');
      await expect(second).toBeEnabled();
    } finally { release.resolve(); }
    await expect(page.getByRole('alert')).toContainText('This task has a new assignment');
    await expect(other.getByRole('region', { name: 'Workspace approval' })).toBeVisible();
    await second.click();
    await expect(other.getByRole('button', { name: /^Second check transcript/ })).toContainText('stopped');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await other.close();
  });
});

test('shows one card for a delegated task request whether or not its transcript is open', async ({ page }) => {
  // The specialist's request stays visible after a restart that leaves the host without project tools.
  const { agent } = workspaceTools();
  await withBrowserHost({ agent }, async host => {
    await openWorkspace(page, host);
    const created = await page.request.post(host.url + 'api/v1/conversations', { headers: { Origin: new URL(host.url).origin }, data: { title: 'Delegated check' } });
    await expect(created).toBeOK();
    const parent: ConversationSnapshot = await created.json();
    const approval = { taskId: '27', park: 3, arguments: '{\n  "command": "pwd"\n}', stale: true as const };
    const delegation = { conversationId: '98765', assignmentId: '97', title: 'Check the directory.', status: 'running' as const };
    const child: ConversationSnapshot = { ...parent, id: delegation.conversationId, status: 'running',
      messages: [{ id: '10', role: 'user', text: 'Check the directory.' }], liveTools: [{ name: 'bash', status: 'sleeping', output: '', approval }] };
    parent.status = 'running';
    // The parent's delegate slot carries the request, which also appears in the specialist's snapshot.
    parent.liveTools = [];
    parent.delegations = [{ ...delegation, status: 'waiting', approvals: [{ name: 'bash', approval }] }];
    const streams = new Set<string>();
    for (const snapshot of [parent, child]) {
      await page.route('**/conversations/' + snapshot.id + '/events?delta=1', route => {
        streams.add(snapshot.id);
        return route.fulfill({
          contentType: 'text/event-stream', body: 'retry: 100\nevent: snapshot\ndata: ' + JSON.stringify({ version: 1, snapshot }) + '\n\n'
        });
      });
    }
    await page.route('**/conversations/' + child.id, route => route.fulfill({ json: child }));
    const decisions: string[] = [];
    await page.route('**/workspace-approvals/*', route => {
      decisions.push(new URL(route.request().url()).pathname.replace(/^.*\/conversations\//, '') + ' ' + route.request().postData());
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(host.url + 'chats/' + parent.id);
    const cards = page.getByRole('region', { name: 'Workspace approval' });
    const toggle = page.getByRole('button', { name: /^Check the directory. transcript/ });
    await expect(toggle).toContainText('· waiting for approval');
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText('Approve bash in this workspace?');
    await expect(cards).toContainText('This request was made under a previous workspace configuration.');
    await expect(page.getByRole('status').filter({ hasText: /^Check the directory. needs approval for bash\.$/ })).toBeAttached();
    expect(streams.has(child.id)).toBe(false);
    await toggle.click();
    await expect(page.getByRole('region', { name: 'Check the directory. transcript' }).getByRole('region', { name: 'Workspace approval' })).toBeVisible();
    await expect(cards).toHaveCount(1);
    await cards.getByRole('button', { name: 'Approve', exact: true }).click();
    // The decision goes to the specialist's conversation and names the park on the parent's delegate slot.
    await expect.poll(() => decisions).toEqual(['98765/workspace-approvals/27 {"allow":true,"park":3}']);
    child.liveTools = [{ name: 'bash', status: 'running', output: '' }];
    parent.delegations = [delegation];
    await expect(cards).toHaveCount(0);
    await expect(toggle).toContainText('· running');
    await expect(page.getByRole('status').filter({ hasText: /needs approval/ })).toHaveCount(0);
  });
});

test('offers the YOLO setting when the host comes back with project access', async ({ page }) => {
  const { extension, agent, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], agent, workspaceApproval }, async host => {
    await openWorkspace(page, host);
    const created = await page.request.post(host.url + 'api/v1/conversations', { headers: { Origin: new URL(host.url).origin }, data: { title: 'Restarted host' } });
    await expect(created).toBeOK();
    const snapshot: ConversationSnapshot = await created.json();
    // Until the restart, the host reports no project access.
    let restarted = false;
    await page.route('**/api/v1/agent', route => restarted ? route.fallback()
      : route.fulfill({ json: { model: agent.model } }));
    // Each stream ends at once, so the browser keeps reconnecting, as it does while the host restarts.
    await streamSnapshot(page, snapshot);
    await page.goto(host.url + 'chats/' + snapshot.id);
    await page.getByRole('button', { name: /^Runtime settings/ }).click();
    const panel = page.getByRole('dialog', { name: 'Runtime settings' });
    await expect(panel.getByLabel('Model')).toBeVisible();
    await expect(panel.getByLabel('Workspace approvals')).toHaveCount(0);
    restarted = true;
    await expect(panel.getByLabel('Workspace approvals')).toBeVisible();
  });
});

test('remembers the development project in a new chat and pins the original selection', async ({ page }) => {
  const { extension, agent, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], agent,
    workspaceApproval: { ...workspaceApproval, projects: [
      { id: 'source', directory: '/srv/source', scope: 'source' }, { id: 'second', directory: '/srv/second', scope: 'second' }
    ] }
  }, async host => {
    await openWorkspace(page, host);
    const settings = page.getByRole('button', { name: /Runtime settings/ });
    await settings.click();
    const project = page.getByRole('combobox', { name: 'Project', exact: true });
    await expect(project).toHaveValue('source');
    await expect(project.getByRole('option', { name: 'pipal-scratch', exact: true })).toHaveCount(0);
    await project.selectOption('second');
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await send(page, 'Remember this project');
    await expect(page).toHaveURL(/chats\/\d+/);
    await expect(settings).toBeEnabled();
    await settings.click();
    await expect(project).toHaveValue('second');
    await expect(project).toBeDisabled();
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await send(page, '/new');
    await expect(project).toBeHidden();
    await expect(page).not.toHaveURL(/chats\/\d+/);
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('second');
    await expect(project).toBeEnabled();
    await expect(page.getByLabel('Workspace approvals')).toHaveValue('ask');
  });
});

function projectPicker(page: Page) {
  const { extension, agent, workspaceApproval } = workspaceTools();
  const projects = [{ id: 'source', directory: '/srv/source', scope: 'source' }];
  const options = { extensions: [extension], agent, workspaceApproval: {
    ...workspaceApproval, projects, async openProject(id: string) { projects.push({ id, directory: '/srv/' + id, scope: id }); }
  } };
  const settings = page.getByRole('button', { name: /^Runtime settings/ });
  const close = page.getByRole('button', { name: 'Close runtime settings' });
  const project = page.getByRole('combobox', { name: 'Project', exact: true });
  return { options, projects, settings, close, project };
}

test('suggests scratch and lets a user name a project before sending the first message', async ({ page }) => {
  const { options, projects, settings, close, project } = projectPicker(page);
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await settings.click();
    await expect(project).toHaveValue('pipal-scratch');
    await project.fill('Discourse Dev');
    await close.click();
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('Discourse Dev');
    await project.fill('../outside');
    await expect(project).toHaveAttribute('aria-invalid', 'true');
    await close.click();
    await message.fill('Use my project');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await settings.click();
    await project.fill('Discourse Dev');
    await project.press('Enter');
    expect(projects.map(p => p.id)).toEqual(['source']);
    await close.click();
    await expect(message).toHaveValue('Use my project');
    await expect(page).toHaveURL(host.url + 'chats/new');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page).toHaveURL(/chats\/\d+/);
    await expect(settings).toBeEnabled();
    await settings.click();
    await expect(project).toHaveValue('Discourse Dev');
    await expect(project).toBeDisabled();
    await close.click();
    await send(page, '/new');
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('Discourse Dev');
    await project.fill('source');
    await expect(project).toHaveValue('source');
    expect(projects.map(p => p.id)).toEqual(['source', 'Discourse Dev']);
  });
});

test('offers scratch directly alongside a remembered project before its directory exists', async ({ page }) => {
  const { options, projects, settings, close, project } = projectPicker(page);
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const suggestions = page.getByRole('dialog', { name: 'Runtime settings' }).locator('datalist option');
    await settings.click();
    await project.fill('source');
    await close.click();
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('source');
    await expect(suggestions).toHaveText(['pipal-scratch', 'source']);
    await project.fill('pipal-scratch');
    expect(projects.map(p => p.id)).toEqual(['source']);
    await close.click();
    await send(page, 'Use the scratch project');
    await expect(page).toHaveURL(/chats\/\d+/);
    await expect(settings).toBeEnabled();
    await send(page, '/new');
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('pipal-scratch');
    await expect(suggestions).toHaveText(['pipal-scratch', 'source']);
    expect(projects.map(p => p.id)).toEqual(['source', 'pipal-scratch']);
  });
});

function locationFixture() {
  const { agent, extension, workspaceApproval } = workspaceTools();
  let settings: WorkspaceSettings = { revision: 0, enabled: [], defaultLocation: null, locations: [
    { id: 'local', account: 'pipal', host: 'chat', directory: '/local/projects' },
    { id: 'ssh', account: 'builder', host: 'build', directory: '/remote/projects' }
  ] };
  const bindings = new Map<WorkspaceLocation, WorkspaceBinding>();
  bindings.set('docker', { scope: 'docker' });
  for (const id of ['local', 'ssh'] as const) {
    const projects: { id: string; directory: string; scope: string }[] = [];
    bindings.set(id, { scope: id, projects, async openProject(name) {
      if (!projects.some(p => p.id === name)) projects.push({ id: name, directory: '/' + id + '/' + name, scope: id + '/' + name });
    } });
  }
  const locations: WorkspaceLocations = {
    settings: () => settings,
    binding: id => settings.enabled.includes(id) && !settings.locations.find(item => item.id === id)?.error ? bindings.get(id) : undefined,
    async save(input) {
      if (input.revision !== settings.revision) throw new RuntimeError(409, 'Another session changed the workspace settings.');
      settings = { ...settings, ...input, revision: settings.revision + 1,
        locations: settings.locations.map(item => input.enabled.includes(item.id) ? { ...item, error: undefined } : item) };
      return settings;
    }
  };
  return { agent, extensions: [extension], workspaceApproval: { ...workspaceApproval, locations } };
}

test('starts new chats in YOLO mode by default and remembers a draft approval override', async ({ page }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['local'];
  prefs.defaultLocation = 'local';
  await withBrowserHost({
    ...options,
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Command finished.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' })
  }, async host => {
    await openWorkspace(page, host);
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    const preference = page.getByRole('checkbox', { name: 'Start new chats in YOLO mode' });
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const allow = approval.getByRole('button', { name: 'Approve', exact: true });
    const openSettings = async () => {
      await send(page, '/settings');
      await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    };
    const saveSettings = async () => {
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByText('Workspace settings saved.', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Close settings' }).click();
    };

    await openSettings();
    await expect(preference).not.toBeChecked();
    await expect(preference).toHaveAccessibleDescription(/including chats and the saved model login/);
    await preference.check();
    await saveSettings();
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    await page.reload();
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    await send(page, 'Run without approval.');
    await expect(page.getByText('Command finished.', { exact: true })).toBeVisible();
    const yoloChat = page.url();

    await send(page, '/new');
    await runtime.click();
    const mode = page.getByLabel('Workspace approvals');
    await expect(mode).toHaveValue('yolo');
    await expect(mode).toHaveAccessibleDescription(/YOLO skips approval.*Pipal service user/);
    await mode.selectOption('ask');
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await openSettings();
    await expect(preference).toBeChecked();
    await page.reload();
    await expect(runtime).not.toHaveAccessibleName(/YOLO/);
    await send(page, 'Ask before running.');
    await expect(approval).toContainText('"command": "pwd"');
    await expect(approval).toContainText('Local commands run as the Pipal service user');
    await expect(approval).toContainText('including chats and the saved model login');
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 320, height: viewport.height });
    await expect(page.getByRole('button', { name: 'Stop response', exact: true })).toBeInViewport({ ratio: 1 });
    expect((await runtime.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    await page.setViewportSize(viewport);
    await allow.click();
    await expect(page.getByText('Command finished.', { exact: true })).toBeVisible();

    await openSettings();
    await expect(preference).toBeChecked();
    await preference.uncheck();
    await saveSettings();
    await page.goto(yoloChat);
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    await send(page, '/new');
    await expect(runtime).not.toHaveAccessibleName(/YOLO/);
  });
});

test('uses the execution location for approval warnings in identically named projects', async ({ page }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['local', 'ssh'];
  prefs.defaultLocation = 'local';
  await withBrowserHost({
    ...options, mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' })
  }, async host => {
    await openWorkspace(page, host);
    const card = page.getByRole('region', { name: 'Workspace approval' });
    await send(page, 'Check here.');
    await expect(card).toContainText('This machine · pipal-scratch');
    await expect(card).toContainText('Pipal service user');
    await card.getByRole('button', { name: 'Deny' }).click();
    await page.getByRole('button', { name: /^Workspace, / }).click();
    const dialog = page.getByRole('dialog', { name: 'Workspace', exact: true });
    await expect(dialog.getByRole('radio', { name: 'No workspace' })).toHaveAccessibleDescription(/host tools remain available/);
    await dialog.getByRole('radio', { name: 'SSH machine' }).check();
    await dialog.getByRole('button', { name: 'Switch workspace' }).click();
    await send(page, 'Check there.');
    await expect(card).toContainText('SSH machine · pipal-scratch');
    await expect(card).not.toContainText('Pipal service user');
  });
});

test('labels Docker and explains shell network access in Settings and Runtime', async ({ page }) => {
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  settings.locations.push({ id: 'docker', directory: '/workspace' });
  settings.enabled = ['docker', 'local'];
  settings.defaultLocation = 'docker';
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const preferences = page.getByRole('region', { name: 'Project workspace' });
    const hint = 'Shell commands run without network access.';
    await expect(preferences.getByRole('checkbox', { name: 'Docker', exact: true })).toHaveAccessibleDescription(new RegExp(hint));
    await expect(preferences.getByText(hint, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close settings' }).click();
    await page.getByRole('button', { name: /^Runtime settings.*Docker/ }).click();
    const panel = page.getByRole('dialog', { name: 'Runtime settings' });
    const selector = panel.getByRole('combobox', { name: 'Location', exact: true });
    await expect(selector.getByRole('option', { name: 'Docker', exact: true })).toHaveAttribute('value', 'docker');
    await expect(panel.getByText(hint, { exact: true })).toBeVisible();
    await expect(panel.getByText(/Local commands run/)).toHaveCount(0);
    await selector.selectOption('local');
    await expect(panel.getByText(hint, { exact: true })).toBeHidden();
    await expect(panel.getByText(/Local commands run/)).toBeVisible();
  });
});

test('keeps the Workspace tab available when an older server returns 404 and recovers on retry', async ({ page }) => {
  await withBrowserHost(locationFixture(), async host => {
    await openWorkspace(page, host);
    await page.route('**/api/v1/settings/workspace', route => route.fulfill({
      status: 404, json: { error: 'Unknown endpoint.' }
    }), { times: 1 });
    await send(page, '/settings');
    await expect(page.getByRole('tab', { name: 'Account', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Project workspace', { exact: true })).toHaveCount(0);
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: 'Workspace' });
    await expect(panel.getByRole('alert')).toContainText('Update or restart the Pipal server');
    await panel.getByRole('button', { name: 'Retry workspace settings' }).click();
    await expect(panel.getByLabel('This machine', { exact: true })).toBeVisible();
    await expect(panel.getByLabel('SSH machine', { exact: true })).toBeVisible();
    await expect(panel.getByRole('alert')).toHaveCount(0);
  });
});

test('pins the displayed location and project and keeps stale drafts on their original machine', async ({ page, context }) => {
  await withBrowserHost(locationFixture(), async host => {
    await openWorkspace(page, host);
    const chip = page.getByRole('button', { name: /^Runtime settings/ });
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('No workspace');
    await send(page, '/settings');
    const workspaceTab = page.getByRole('tab', { name: 'Workspace', exact: true });
    await workspaceTab.click();
    const preferences = page.getByRole('region', { name: 'Project workspace' });
    const local = preferences.getByLabel('This machine', { exact: true });
    const ssh = preferences.getByLabel('SSH machine', { exact: true });
    const save = preferences.getByRole('button', { name: 'Save changes' });
    await expect(local).not.toBeChecked();
    await expect(preferences).toContainText('pipal@chat');
    await expect(preferences).toContainText('/remote/projects');
    await expect(preferences).toContainText('including chats and the saved model login');
    await local.check();
    await ssh.check();
    await page.getByRole('tab', { name: 'Extensions' }).click();
    await expect(preferences).toBeHidden();
    await workspaceTab.click();
    await expect(local).toBeChecked();
    await expect(ssh).toBeChecked();
    await expect(preferences.getByLabel('Default for new chats')).toHaveValue('local');
    await save.click();
    await expect(preferences.getByRole('status')).toHaveText('Workspace settings saved.');
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pipal-scratch');
    await chip.click();
    await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveValue('local');
    await page.getByRole('combobox', { name: 'Project', exact: true }).fill('Discourse');
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await send(page, 'Use my local checkout');
    await expect(page).toHaveURL(/chats\/\d+/);
    const pinnedUrl = page.url();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · Discourse');

    const draft = await context.newPage();
    await draft.goto(host.url + 'chats/new');
    const text = draft.getByRole('textbox', { name: 'Message', exact: true });
    await text.fill('Use the same checkout');
    const destination = draft.getByRole('button', { name: /^Runtime settings/ });
    await expect(draft.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · Discourse');
    const untouched = await context.newPage();
    await untouched.goto(host.url + 'chats/new');
    await expect(untouched.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · Discourse');
    await send(page, '/settings');
    await workspaceTab.click();
    await local.uncheck();
    await expect(ssh).toBeChecked();
    await expect(preferences.getByLabel('Default for new chats')).toHaveCount(0);
    await save.click();
    await expect(preferences.getByRole('status')).toHaveText('Workspace settings saved.');
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page).toHaveURL(pinnedUrl);
    await expect(page.getByText(/Restore access in Settings or switch workspaces beside the chat title/)).toBeVisible();
    await chip.click();
    await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Project', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Close runtime settings' }).click();

    await expect(draft.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await expect(untouched.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · pipal-scratch');
    await expect(draft.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · Discourse');
    await expect(text).toHaveValue('Use the same checkout');
    await destination.click();
    await draft.getByRole('combobox', { name: 'Location', exact: true }).selectOption('ssh');
    await expect(draft.getByRole('combobox', { name: 'Project', exact: true })).toHaveValue('pipal-scratch');
    await expect(draft.getByLabel('Workspace approvals')).toHaveValue('ask');
    await draft.getByRole('button', { name: 'Close runtime settings' }).click();
    const creation = draft.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/conversations'));
    await draft.getByRole('button', { name: 'Send', exact: true }).click();
    expect((await creation).postDataJSON()).toMatchObject({ location: 'ssh', project: 'pipal-scratch' });
    await expect(draft).toHaveURL(/chats\/\d+/);
    await draft.reload();
    await expect(draft.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · pipal-scratch');
    await page.getByRole('button', { name: 'Open workspace settings' }).click();
    await expect(workspaceTab).toBeFocused();
    await local.check();
    await save.click();
    await expect(preferences.getByRole('status')).toHaveText('Workspace settings saved.');
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page.getByText(/Restore access in Settings or switch workspaces beside the chat title/)).toBeHidden();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · Discourse');
  });
});

test('an open chat sees its pinned workspace recover after a change outside the browser', async ({ page }) => {
  const options = locationFixture();
  const locations = options.workspaceApproval.locations;
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    await page.getByRole('checkbox', { name: 'This machine', exact: true }).check();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Workspace settings saved.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close settings' }).click();
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pipal-scratch');
    await runtime.click();
    await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    await send(page, 'Use this checkout');
    await expect(page).toHaveURL(/chats\/\d+$/);
    const warning = page.getByText(/Restore access in Settings or switch workspaces beside the chat title/);
    const update = (enabled: WorkspaceLocation[]) => page.request.put(host.url + 'api/v1/settings/workspace', {
      headers: { Origin: new URL(host.url).origin },
      data: { revision: locations.settings().revision, enabled, defaultLocation: enabled[0] ?? null }
    });
    await expect(await update([])).toBeOK();
    await expect(warning).toBeVisible();
    await page.reload();
    await expect(warning).toBeVisible();
    await expect(await update(['local'])).toBeOK();
    await expect(warning).toBeHidden();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('This machine · pipal-scratch');
  });
});

test('a competing settings save restores the winning selection and lets the owner try again', async ({ page }) => {
  await withBrowserHost(locationFixture(), async host => {
    await openWorkspace(page, host);
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: 'Workspace' });
    const local = panel.getByLabel('This machine', { exact: true });
    const ssh = panel.getByLabel('SSH machine', { exact: true });
    const save = panel.getByRole('button', { name: 'Save changes' });
    await local.check();
    await expect(await page.request.put(host.url + 'api/v1/settings/workspace', {
      headers: { Origin: new URL(host.url).origin }, data: { revision: 0, enabled: ['ssh'], defaultLocation: 'ssh' }
    })).toBeOK();
    await save.click();
    await expect(panel.getByRole('alert')).toContainText('Another session');
    await expect(local).not.toBeChecked();
    await expect(ssh).toBeChecked();
    await expect(save).toBeDisabled();
    await local.check();
    await save.click();
    await expect(panel.getByRole('status')).toHaveText('Workspace settings saved.');
    await expect(panel.getByRole('alert')).toHaveCount(0);
  });
});

test('keeps SSH setup under Advanced and explicitly creates chats with the workspace off', async ({ page }) => {
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  const setup = 'Configure a pinned host key on the server and restart Pipal.';
  settings.locations = settings.locations.map(row => row.id === 'ssh' ? { id: 'ssh', setup } : row);
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, '/settings');
    await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
    const preferences = page.getByRole('region', { name: 'Project workspace' });
    await expect(preferences.getByRole('checkbox', { name: 'SSH machine', exact: true })).toHaveCount(0);
    await expect(preferences.getByRole('checkbox', { name: 'This machine' })).not.toBeChecked();
    await expect(preferences.getByLabel('Default for new chats')).toHaveCount(0);
    await expect(preferences.getByText(setup)).toBeHidden();
    await preferences.getByText('Advanced', { exact: true }).click();
    await expect(preferences.getByText(setup)).toBeVisible();
    await page.getByRole('button', { name: 'Close settings' }).click();
    await page.getByRole('button', { name: /^Runtime settings/ }).click();
    await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Close runtime settings' }).click();
    const creation = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/conversations'));
    await send(page, 'Chat without a workspace');
    expect((await creation).postDataJSON()).toMatchObject({ location: 'none' });
    await expect(page).toHaveURL(/chats\/\d+/);
  });
});

test('retries an unavailable SSH workspace and retains the saved default after a failed change', async ({ page }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['ssh'];
  prefs.defaultLocation = 'ssh';
  prefs.locations.find(item => item.id === 'ssh')!.error = 'SSH connection timed out.';
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.fill('Keep this on the build machine');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'review workspace settings' }).click();
    await expect(page.getByRole('tab', { name: 'Workspace', exact: true })).toHaveAttribute('aria-selected', 'true');
    const preferences = page.getByRole('region', { name: 'Project workspace' });
    await expect(preferences).toContainText('SSH connection timed out.');
    await preferences.getByRole('button', { name: 'Retry connection' }).click();
    await expect(preferences.getByRole('status')).toHaveText('Workspace settings saved.');
    const local = preferences.getByLabel('This machine', { exact: true });
    await local.check();
    await preferences.getByLabel('Default for new chats').selectOption('local');
    await page.route('**/settings/workspace', route => route.fulfill({ status: 503, json: { error: 'The local projects folder is read-only.' } }), { times: 1 });
    await preferences.getByRole('button', { name: 'Save changes' }).click();
    await expect(preferences.getByRole('alert')).toHaveText('The local projects folder is read-only.');
    await expect(local).not.toBeChecked();
    await expect(preferences.getByLabel('SSH machine', { exact: true })).toBeChecked();
    await expect(preferences.getByLabel('Default for new chats')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · pipal-scratch');
    await expect(message).toHaveValue('Keep this on the build machine');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  });
});

test('recovers an SSH draft and its lost create reply after the default changes', async ({ page }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['local', 'ssh'];
  prefs.defaultLocation = 'ssh';
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · pipal-scratch');
    const headers = { Origin: new URL(host.url).origin };
    const settings = { model: 'faux/faux-1', thinkingLevel: null, location: 'ssh' as const, project: 'Old checkout' };
    const attempt = { ...settings, title: 'Continue the original checkout', requestId: crypto.randomUUID() };
    const created = await page.request.post(host.url + 'api/v1/conversations', { headers, data: attempt });
    await expect(created).toBeOK();
    const original: ConversationSnapshot = await created.json();
    const chatApi = host.url + 'api/v1/conversations/' + original.id;
    await expect(await page.request.patch(chatApi, { headers, data: { yolo: true } })).toBeOK();
    const stale = await page.request.post(host.url + 'api/v1/conversations', {
      headers, data: { ...attempt, yolo: false, firstMessage: { text: attempt.title } }
    });
    expect(stale.status()).toBe(409);
    expect((await (await page.request.get(chatApi)).json()).messages).toEqual([]);
    await expect(await page.request.put(host.url + 'api/v1/settings/workspace', {
      headers, data: { revision: prefs.revision, enabled: prefs.enabled, defaultLocation: 'local' }
    })).toBeOK();
    await page.evaluate(({base, settings, attempt}) => {
      sessionStorage.setItem('pipal.draft:v2:' + base + ':', JSON.stringify({
        text: attempt.title, attachments: [], settings, creation: attempt
      }));
    }, {base: new URL(host.url).pathname, settings, attempt});
    await page.reload();
    await expect(page.getByRole('button', { name: /^Workspace, / })).toContainText('SSH machine · Old checkout');
    const creation = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/conversations'));
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    expect((await creation).postDataJSON()).toMatchObject({ ...attempt, location: 'ssh' });
    await expect(page).toHaveURL(host.url + 'chats/' + original.id);
    await expect.poll(async () => (await (await page.request.get(chatApi)).json()).yolo).toBeUndefined();
  });
});

test('keeps composer and picker controls touch-sized on narrow screens and wide touchscreens', async ({ page, isMobile }) => {
  // Exercise each condition independently with a narrow desktop and a wide mobile viewport.
  await page.setViewportSize({ width: isMobile ? 1024 : 540, height: 900 });
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  settings.enabled = ['local'];
  settings.defaultLocation = 'local';
  async function checkTarget(control: Locator) {
    const { width, height } = (await control.boundingBox())!;
    expect(Math.min(width, height), control.toString()).toBeGreaterThanOrEqual(44);
  }
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await checkTarget(page.getByRole('button', { name: 'Attach files' }));
    await checkTarget(page.getByRole('button', { name: 'Send', exact: true }));
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    await checkTarget(runtime);
    await runtime.click();
    const closeRuntime = page.getByRole('button', { name: 'Close runtime settings' });
    await checkTarget(closeRuntime);
    await checkTarget(page.getByRole('combobox', { name: 'Model', exact: true }));
    await checkTarget(page.getByLabel('Project', { exact: true }));
    await closeRuntime.click();

    const workspace = page.getByRole('button', { name: /^Workspace, / });
    await checkTarget(workspace);
    await workspace.click();
    const dialog = page.getByRole('dialog', { name: 'Workspace', exact: true });
    await checkTarget(dialog.getByRole('button', { name: 'Close workspace' }));
    await checkTarget(dialog.getByLabel('Project', { exact: true }));
    const use = dialog.getByRole('button', { name: 'Use workspace' });
    await checkTarget(use);

    await dialog.getByRole('radio', { name: 'No workspace' }).check();
    await use.click();
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(workspace).toHaveAccessibleName('Workspace, No workspace');
    await checkTarget(workspace);
    expect((await workspace.boundingBox())!.y).toBe((await runtime.boundingBox())!.y);
  });
});

test('switches workspaces in one conversation, keeps the draft and history and resets approvals', async ({ page }) => {
  const options = locationFixture();
  const prefs = options.workspaceApproval.locations.settings();
  prefs.enabled = ['docker', 'local'];
  prefs.defaultLocation = 'docker';
  prefs.defaultYolo = true;
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    const chip = page.getByRole('button', { name: /^Workspace, / });
    const dialog = page.getByRole('dialog', { name: 'Workspace', exact: true });
    const switchButton = dialog.getByRole('button', { name: 'Switch workspace' });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await expect(chip).toContainText('Docker');
    await expect(page.locator('[data-pipal-region="composer"] .workspace-chip')).toBeVisible();
    await chip.click();
    await expect(dialog.getByRole('radio', { name: 'SSH machine' })).toHaveCount(0);
    await dialog.getByRole('radio', { name: 'No workspace' }).check();
    await dialog.getByRole('button', { name: 'Use workspace' }).click();
    await expect(chip).toContainText('No workspace');
    await chip.click();
    await dialog.getByRole('radio', { name: 'Docker' }).check();
    await dialog.getByRole('button', { name: 'Use workspace' }).click();
    await send(page, 'Remember this conversation');
    await expect(page).toHaveURL(/chats\/\d+$/);
    const url = page.url();
    await expect(chip).toBeEnabled();
    await expect(page.locator('[data-pipal-region="header"] .workspace-chip')).toBeVisible();
    await expect(page.locator('[data-pipal-region="composer"] .workspace-chip')).toHaveCount(0);
    const runtime = page.getByRole('button', { name: /^Runtime settings/ });
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    await message.fill('My unsent draft');
    await chip.click();
    await dialog.getByRole('radio', { name: 'This machine' }).check();
    await expect(dialog).toContainText('Files and routines stay');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(chip).toContainText('Docker');
    await chip.click();
    await dialog.getByRole('radio', { name: 'This machine' }).check();
    const project = dialog.getByLabel('Project', { exact: true });
    await project.fill('../invalid');
    await expect(switchButton).toBeDisabled();
    await project.fill('My project');
    // Another tab enables YOLO after the switch clears approvals but before the PATCH reply arrives.
    const endpoint = url.replace('/chats/', '/api/v1/conversations/');
    await page.route(endpoint + '?summary=1', async route => {
      const response = await route.fetch();
      await expect(chip).toHaveAccessibleName('Workspace, This machine · My project');
      await expect(runtime).not.toHaveAccessibleName(/YOLO/);
      const headers = { Origin: new URL(host.url).origin };
      await expect(await page.request.patch(endpoint, { headers, data: { yolo: true, workspaceRevision: 1 } })).toBeOK();
      await expect(runtime).toHaveAccessibleName(/YOLO/);
      await route.fulfill({ response });
    }, { times: 1 });
    await switchButton.click();
    await expect(message).toBeEditable();
    await expect(chip).toHaveAccessibleName('Workspace, This machine · My project');
    await expect(chip).toBeInViewport({ ratio: 1 });
    expect(await chip.locator('span').first().evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true);
    await expect(page).toHaveURL(url);
    await expect(message).toHaveValue('My unsent draft');
    await expect(runtime).toHaveAccessibleName(/YOLO/);
    const change = page.getByText('Workspace changed from Docker to This machine · My project.', { exact: true });
    await expect(change).toBeVisible();
    await page.reload();
    await expect(change).toBeVisible();
    await expect(page.getByRole('article').getByText('Remember this conversation', { exact: true })).toBeVisible();
    await chip.click();
    await dialog.getByRole('radio', { name: 'No workspace' }).check();
    await switchButton.click();
    await expect(chip).toContainText('No workspace');
    await send(page, '/new');
    await expect(chip).toContainText('Docker');
    expect(prefs.defaultLocation).toBe('docker');
  });
});

test('closes an outdated workspace confirmation when another session switches the chat', async ({ page }) => {
  const options = locationFixture();
  const settings = options.workspaceApproval.locations.settings();
  settings.enabled = ['local', 'docker'];
  settings.defaultLocation = 'docker';
  await withBrowserHost(options, async host => {
    await openWorkspace(page, host);
    await send(page, 'Start in Docker');
    await expect(page).toHaveURL(/chats\/\d+$/);
    const id = page.url().split('/').pop();
    const chip = page.getByRole('button', { name: /^Workspace, / });
    await chip.click();
    const dialog = page.getByRole('dialog', { name: 'Workspace', exact: true });
    await dialog.getByRole('radio', { name: 'This machine' }).check();
    await expect(dialog.getByRole('button', { name: 'Switch workspace' })).toBeEnabled();
    const url = host.url + 'api/v1/conversations/' + id;
    const headers = { Origin: new URL(host.url).origin };
    expect(await page.request.patch(url, { headers, data: { location: 'none', workspaceRevision: 0 } })).toBeOK();
    await expect(dialog).toBeHidden();
    await expect(chip).toHaveAccessibleName('Workspace, No workspace');
    await expect(page.getByText('Workspace changed from Docker to No workspace.')).toBeVisible();
    const message = page.waitForRequest(req => req.method() === 'POST' && req.url() === url + '/messages');
    await send(page, 'Continue without a workspace');
    expect((await message).postDataJSON()).toMatchObject({ workspaceRevision: 1 });
    await expect(page.getByText('Local echo: Continue without a workspace', { exact: true })).toBeVisible();
    await chip.click();
    await dialog.getByRole('button', { name: 'Manage workspaces' }).click();
    await expect(page.getByRole('tab', { name: 'Workspace', exact: true })).toHaveAttribute('aria-selected', 'true');
  });
});
