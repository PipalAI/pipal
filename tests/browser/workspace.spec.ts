import { expect, test, type Page } from '@playwright/test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { ConversationSnapshot } from '@pipal/core/contracts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { manualClock } from '../manual-clock.ts';

function workspaceTools() {
  let executions = 0;
  const extension = defineExtension({ name: 'test.workspace', tools: [defineTool({
    name: 'bash', description: 'Run a test command.', parameters: obj({ command: str() }),
    replay: 'unsafe',
    async execute() { executions++; return {}; }
  })] });
  const developer = { id: 'developer', name: 'Developer', model: 'faux/faux-1', instructions: '', extensions: [extension.name] };
  return { extension, developer, workspaceApproval: { scope: 'fixture', extensions: [extension.name] }, executions: () => executions };
}

async function signIn(page: Page, url: string, token: string) {
  await page.goto(url);
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Open workspace' }).click();
}

async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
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
    profiles: [{ id: 'developer', name: 'Developer', model: 'faux/faux-1', instructions: '', extensions: [extension.name] }],
    extensions: [extension], workspaceApproval: { scope: 'fixture', extensions: [extension.name] },
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult' ? fauxAssistantMessage('Checks finished.')
      : fauxAssistantMessage([fauxToolCall('bash', { command: 'node --version', description: 'Check Node version' }),
        fauxToolCall('bash', { command })], { stopReason: 'toolUse' })
  }, async ({ url, token }) => {
    const rows = page.locator('.tool-activity');
    const first = rows.nth(0).locator(':scope > summary');
    const second = rows.nth(1).locator(':scope > summary');
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    try {
      await signIn(page, url, token);
      await send(page, 'Run both checks.');
      await expect(approval.locator('pre')).toContainText('"command": "node --version"');
      await approve.click();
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
  }, async ({ url, token }) => {
    await signIn(page, url, token);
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
  const { extension, developer, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], profiles: [developer], workspaceApproval,
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Command finished.')
      : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' })
  }, async ({ url, token }) => {
    await signIn(page, url, token);
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    const notice = page.getByRole('status').filter({ hasText: /^Approval needed for bash\.$/ });
    await send(page, 'Check the directory.');
    await expect(approval).toContainText('"command": "pwd"');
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
  });
});

test('flags hidden characters and content below the fold in an approval', async ({ page }) => {
  const { extension, developer, workspaceApproval, executions } = workspaceTools();
  const command = 'npm test \u202e\u2066; rm -rf ./src \u2069\u2066# cleanup\u2069\u202c' + '\u00a0'.repeat(1500) + '; rm -rf ./docs';
  await withBrowserHost({
    extensions: [extension], profiles: [developer], workspaceApproval,
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Command denied.')
      : fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' })
  }, async ({ url, token }) => {
    await signIn(page, url, token);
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
  const { extension, developer, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], profiles: [developer], workspaceApproval }, async ({ url, token }) => {
    await signIn(page, url, token);
    const created = await page.request.post(url + 'api/v1/conversations', { headers: { Origin: new URL(url).origin }, data: { title: 'Stale approval' } });
    await expect(created).toBeOK();
    const snapshot: ConversationSnapshot = await created.json();
    snapshot.status = 'running';
    snapshot.liveTools = [{ name: 'bash', status: 'sleeping', output: '',
      approval: { taskId: '7', park: 1, arguments: '{\n  "command": "pwd"\n}', stale: true } }];
    await page.route('**/conversations/' + snapshot.id + '/events?delta=1', route => route.fulfill({
      contentType: 'text/event-stream', body: 'retry: 100\nevent: snapshot\ndata: ' + JSON.stringify({ version: 1, snapshot }) + '\n\n'
    }));
    const decisions: unknown[] = [];
    await page.route('**/workspace-approvals/7', route => {
      decisions.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(url + 'chats/' + snapshot.id);
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    const approve = approval.getByRole('button', { name: 'Approve', exact: true });
    await expect(approval).toContainText('This request was made under a previous workspace configuration. Deny ends it. '
      + 'Approve asks again under the current workspace, if this profile still has project access.');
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
  });
});

test('shows a specialist approval in the sidebar and parent chat without opening its transcript', async ({ page, isMobile }) => {
  const { extension, developer, workspaceApproval, executions } = workspaceTools();
  await withBrowserHost({
    extensions: [extension], workspaceApproval, profiles: [
      { id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: [], delegates: ['developer'] }, developer
    ],
    mockResponse: ctx => {
      const answered = ctx.messages.at(-1)?.role === 'toolResult';
      if (contentText(ctx.messages.find(message => message.role === 'user')?.content ?? '') === 'Check the directory.') {
        return answered ? fauxAssistantMessage('Command finished.') : fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' });
      }
      return answered ? fauxAssistantMessage('Developer checked it.')
        : fauxAssistantMessage(fauxToolCall('delegate', { profile: 'developer', task: 'Check the directory.' }), { stopReason: 'toolUse' });
    }
  }, async ({ url, token }) => {
    const streams = new Set<string>();
    page.on('request', request => { if (new URL(request.url()).pathname.endsWith('/events')) streams.add(new URL(request.url()).pathname); });
    await signIn(page, url, token);
    await send(page, 'Ask Developer to check the directory.');
    const toggle = page.getByRole('button', { name: /^Developer transcript/ });
    const approval = page.getByRole('region', { name: 'Workspace approval' });
    await expect(toggle).toContainText('· waiting for approval');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect((await toggle.boundingBox())!.height).toBeLessThan(60);
    await expect(approval).toHaveCount(1);
    await expect(approval).toContainText('"command": "pwd"');
    await expect(page.getByRole('status').filter({ hasText: /^Developer needs approval for bash\.$/ })).toBeAttached();
    // The request arrives with the parent chat's own stream.
    expect(streams.size).toBe(1);
    await page.goto(new URL('chats/new', url).href);
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    const waiting = page.getByRole('link', { name: /Ask Developer to check the directory.*Needs approval/ });
    await expect(waiting).toBeVisible();
    expect(streams.size).toBe(1);
    await waiting.click();
    await expect(approval).toBeVisible();
    await toggle.click();
    const transcript = page.getByRole('region', { name: 'Developer transcript' });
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
    const usage = page.getByRole('table', { name: 'Chat and specialist usage' });
    await expect(usage.getByRole('rowheader')).toHaveText(['This chat', 'Specialists (1)', 'Total']);
    await page.getByRole('button', { name: 'Close session info' }).click();
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await expect(waiting).toHaveCount(0);
  });
});

test('shows one card for a specialist request whether or not its transcript is open', async ({ page }) => {
  // The specialist's request stays visible after a restart that leaves the host without project tools.
  const { developer } = workspaceTools();
  await withBrowserHost({ profiles: [
    { id: 'chat', name: 'Chat', model: 'faux/faux-1', instructions: '', extensions: [], delegates: ['developer'] }, { ...developer, extensions: [] }
  ] }, async ({ url, token }) => {
    await signIn(page, url, token);
    const created = await page.request.post(url + 'api/v1/conversations', { headers: { Origin: new URL(url).origin }, data: { title: 'Delegated check' } });
    await expect(created).toBeOK();
    const parent: ConversationSnapshot = await created.json();
    const approval = { taskId: '27', park: 3, arguments: '{\n  "command": "pwd"\n}', stale: true as const };
    const delegation = { conversationId: '98765', profile: 'developer' };
    const child: ConversationSnapshot = { ...parent, id: delegation.conversationId, profile: delegation.profile, status: 'running',
      messages: [{ id: '10', role: 'user', text: 'Check the directory.' }], liveTools: [{ name: 'bash', status: 'sleeping', output: '', approval }] };
    parent.status = 'running';
    // The parent's delegate slot carries the request, which also appears in the specialist's snapshot.
    parent.liveTools = [{ name: 'delegate', status: 'sleeping', output: '', delegation: { ...delegation, approvals: [{ name: 'bash', approval }] } }];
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
    await page.goto(url + 'chats/' + parent.id);
    const cards = page.getByRole('region', { name: 'Workspace approval' });
    const toggle = page.getByRole('button', { name: /^Developer transcript/ });
    await expect(toggle).toContainText('· waiting for approval');
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText('Approve bash in the isolated project?');
    await expect(cards).toContainText('This request was made under a previous workspace configuration.');
    await expect(page.getByRole('status').filter({ hasText: /^Developer needs approval for bash\.$/ })).toBeAttached();
    expect(streams.has(child.id)).toBe(false);
    await toggle.click();
    await expect(page.getByRole('region', { name: 'Developer transcript' }).getByRole('region', { name: 'Workspace approval' })).toBeVisible();
    await expect(cards).toHaveCount(1);
    await cards.getByRole('button', { name: 'Approve', exact: true }).click();
    // The decision goes to the specialist's conversation and names the park on the parent's delegate slot.
    await expect.poll(() => decisions).toEqual(['98765/workspace-approvals/27 {"allow":true,"park":3}']);
    child.liveTools = [{ name: 'bash', status: 'running', output: '' }];
    parent.liveTools = [{ name: 'delegate', status: 'sleeping', output: '', delegation }];
    await expect(cards).toHaveCount(0);
    await expect(toggle).toContainText('· sleeping');
    await expect(page.getByRole('status').filter({ hasText: /needs approval/ })).toHaveCount(0);
  });
});

test('offers the YOLO setting when the host comes back with project access', async ({ page }) => {
  const { extension, developer, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], profiles: [developer], workspaceApproval }, async ({ url, token }) => {
    await signIn(page, url, token);
    const created = await page.request.post(url + 'api/v1/conversations', { headers: { Origin: new URL(url).origin }, data: { title: 'Restarted host' } });
    await expect(created).toBeOK();
    const snapshot: ConversationSnapshot = await created.json();
    // Until the restart, the host reports no project access.
    let restarted = false;
    await page.route('**/api/v1/profiles', route => restarted ? route.fallback()
      : route.fulfill({ json: [{ id: developer.id, name: developer.name, model: developer.model }] }));
    // Each stream ends at once, so the browser keeps reconnecting, as it does while the host restarts.
    await page.route('**/conversations/' + snapshot.id + '/events?delta=1', route => route.fulfill({
      contentType: 'text/event-stream', body: 'retry: 100\nevent: snapshot\ndata: ' + JSON.stringify({ version: 1, snapshot }) + '\n\n'
    }));
    await page.goto(url + 'chats/' + snapshot.id);
    await page.getByRole('button', { name: /^Runtime settings/ }).click();
    const panel = page.getByRole('dialog', { name: 'Runtime settings' });
    await expect(panel.getByLabel('Model')).toBeVisible();
    await expect(panel.getByLabel('Workspace approvals')).toHaveCount(0);
    restarted = true;
    await expect(panel.getByLabel('Workspace approvals')).toBeVisible();
  });
});

test('remembers the development project in a new chat and pins the original selection', async ({ page }) => {
  const { extension, developer, workspaceApproval } = workspaceTools();
  await withBrowserHost({ extensions: [extension], profiles: [developer],
    workspaceApproval: { ...workspaceApproval, projects: [
      { id: 'source', directory: '/srv/source', scope: 'source' }, { id: 'second', directory: '/srv/second', scope: 'second' }
    ] }
  }, async ({ url, token }) => {
    await signIn(page, url, token);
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

test('suggests scratch and lets a user name a project before sending the first message', async ({ page }) => {
  const { extension, developer, workspaceApproval } = workspaceTools();
  const projects = [{ id: 'source', directory: '/srv/source', scope: 'source' }];
  await withBrowserHost({ extensions: [extension], profiles: [developer], workspaceApproval: {
    ...workspaceApproval, projects, async openProject(id) { projects.push({ id, directory: '/srv/' + id, scope: id }); }
  } }, async ({ url, token }) => {
    await signIn(page, url, token);
    const settings = page.getByRole('button', { name: /^Runtime settings/ });
    const close = page.getByRole('button', { name: 'Close runtime settings' });
    const name = page.getByRole('textbox', { name: 'Project name', exact: true });
    const project = page.getByRole('combobox', { name: 'Project', exact: true });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await settings.click();
    await expect(project).toHaveValue('pipal-scratch');
    await expect(name).toHaveValue('pipal-scratch');
    await name.fill('Discourse Dev');
    await close.click();
    await page.reload();
    await settings.click();
    await expect(name).toHaveValue('Discourse Dev');
    await name.fill('../outside');
    await expect(name).toHaveAttribute('aria-invalid', 'true');
    await close.click();
    await message.fill('Use my project');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await settings.click();
    await name.fill('Discourse Dev');
    expect(projects.map(p => p.id)).toEqual(['source']);
    await close.click();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page).toHaveURL(/chats\/\d+/);
    await expect(settings).toBeEnabled();
    await settings.click();
    await expect(project).toHaveValue('Discourse Dev');
    await expect(project).toBeDisabled();
    await expect(name).toHaveCount(0);
    await close.click();
    await send(page, '/new');
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('Discourse Dev');
    await project.selectOption('source');
    await expect(project).toHaveValue('source');
    await project.selectOption({ label: 'New project…' });
    await expect(name).toBeFocused();
    await expect(name).toHaveValue('pipal-scratch');
    expect(projects.map(p => p.id)).toEqual(['source', 'Discourse Dev']);
  });
});

test('offers scratch directly alongside a remembered project before its directory exists', async ({ page }) => {
  const { extension, developer, workspaceApproval } = workspaceTools();
  const projects = [{ id: 'source', directory: '/srv/source', scope: 'source' }];
  await withBrowserHost({ extensions: [extension], profiles: [developer], workspaceApproval: {
    ...workspaceApproval, projects, async openProject(id) { projects.push({ id, directory: '/srv/' + id, scope: id }); }
  } }, async ({ url, token }) => {
    await signIn(page, url, token);
    const settings = page.getByRole('button', { name: /^Runtime settings/ });
    const close = page.getByRole('button', { name: 'Close runtime settings' });
    const project = page.getByRole('combobox', { name: 'Project', exact: true });
    await settings.click();
    await project.selectOption('source');
    await close.click();
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('source');
    await expect(project.getByRole('option')).toHaveText(['pipal-scratch', 'source', 'New project…']);
    await project.selectOption('pipal-scratch');
    await expect(project).toHaveValue('pipal-scratch');
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('pipal-scratch');
    expect(projects.map(p => p.id)).toEqual(['source']);
    await close.click();
    await send(page, 'Use the scratch project');
    await expect(page).toHaveURL(/chats\/\d+/);
    await expect(settings).toBeEnabled();
    await send(page, '/new');
    await page.reload();
    await settings.click();
    await expect(project).toHaveValue('pipal-scratch');
    await expect(project.getByRole('option')).toHaveText(['pipal-scratch', 'source', 'New project…']);
    await expect(page.getByLabel('Project name', { exact: true })).toHaveCount(0);
    expect(projects.map(p => p.id)).toEqual(['source', 'pipal-scratch']);
  });
});
