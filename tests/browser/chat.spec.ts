import { captureClipboard, openWorkspace, send as sendMessage, signIn, silenceFirstStream, streamSnapshot } from './actions.ts';
import { expect, type APIRequestContext, type Locator, type Page, type Route } from '@playwright/test';
import { formatMessageText, messageLimit, type ConversationSnapshot } from '@pipal/core/contracts';
import pipal from '../../package.json' with { type: 'json' };
import { test, type Harness } from './harness.ts';

async function openChatOptions(button: Locator) {
  await button.locator('..').hover();
  await button.click();
}

async function seedChats(request: APIRequestContext, harness: Harness, titles: string[], archivedTitle?: string) {
  const api = harness.url + '/api/v1';
  const headers = { Origin: harness.origin };
  await expect(await request.post(api + '/session', { headers, data: { token: harness.token } })).toBeOK();
  const chats: ConversationSnapshot[] = [];
  for (const title of titles) {
    const response = await request.post(api + '/conversations', { headers, data: { title } });
    await expect(response).toBeOK();
    const chat: ConversationSnapshot = await response.json();
    if (title === archivedTitle) {
      const archived = await request.patch(api + '/conversations/' + chat.id, { headers, data: { archived: true } });
      await expect(archived).toBeOK();
      chats.push(await archived.json());
    } else {
      chats.push(chat);
    }
  }
  return chats;
}

async function openSnapshot(page: Page, harness: Harness, snapshot: ConversationSnapshot) {
  await streamSnapshot(page, snapshot);
  await page.goto(harness.url + '/chats/' + snapshot.id);
}

function conversationPosts(page: Page) {
  const urls: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/conversations')) urls.push(request.url());
  });
  return urls;
}

// Let the server accept the first POST but drop its reply, then capture every retry.
async function loseFirstReply(page: Page, url: string, status: number) {
  const bodies: { requestId: string; timezone?: string; firstMessage?: { timezone?: string } }[] = [];
  await page.route(url, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    bodies.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.status()).toBe(status);
    if (bodies.length === 1) return route.abort('failed');
    await route.fulfill({ response });
  });
  return bodies;
}

test('loads sign-in options once and retries a failed lookup', async ({page,harness}) => {
  let lookups = 0;
  await page.route('**/api/v1/access', route => {
    lookups++;
    return route.continue();
  });
  await page.goto(harness.url);
  await expect(page.getByLabel('Access token')).toBeVisible();
  expect(lookups).toBe(1);
  await signIn(page, 'wrong-token');
  await expect(page.getByRole('alert')).toHaveText('Invalid access token.');
  expect(lookups).toBe(1);
  await signIn(page, harness.token);
  await expect(page.getByLabel('Message', {exact:true})).toBeVisible();
  expect(lookups).toBe(2);
  await page.route('**/api/v1/access', route => route.abort(), {times:1});
  await page.getByLabel('Message', {exact:true}).fill('/settings');
  await page.getByLabel('Message', {exact:true}).press('Enter');
  await page.getByRole('button', {name:'Sign out', exact:true}).click();
  await expect(page.getByRole('alert')).toHaveText('Could not load sign-in options.');
  await page.getByRole('button', {name:'Retry', exact:true}).click();
  await expect(page.getByLabel('Access token')).toBeVisible();
});

test('keeps the new-chat composer above the keyboard as a draft grows', async ({page,harness,isMobile,message}) => {
  const defaultViewport = page.viewportSize()!;
  await page.setViewportSize({width:384, height:440});
  await openWorkspace(page, harness);
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /\binteractive-widget=resizes-content\b/);
  const composer = page.locator('[data-pipal-region="composer"]');
  const header = page.locator('[data-pipal-region="header"]');
  async function expectComposerToFit() {
    for (const control of [
      message, page.getByRole('button', {name:'Send', exact:true}),
      page.getByRole('button', {name:'Attach files', exact:true}),
      page.getByRole('button', {name:/^Runtime settings/})
    ]) await expect(control).toBeInViewport({ratio:1});
    await expect(composer).toBeInViewport({ratio:1});
    const bounds = (await header.boundingBox())!;
    const gap = (await composer.boundingBox())!.y - (bounds.y + bounds.height);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(await page.evaluate(() => document.scrollingElement!.scrollHeight <= innerHeight)).toBe(true);
    return gap;
  }
  await expectComposerToFit();
  await message.fill(Array.from({length:40}, (_, i) => 'Draft line ' + (i + 1)).join('\n'));
  expect(await expectComposerToFit()).toBeLessThanOrEqual(14);
  expect(await message.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  await page.setViewportSize(defaultViewport);
  if (isMobile) await expectComposerToFit();
});

test('keeps the end of an overflowing welcome region next to the composer', async ({page,harness}) => {
  await page.setViewportSize({width:384, height:440});
  await openWorkspace(page, harness);
  const welcome = page.locator('[data-pipal-region="welcome"]');
  await expect(welcome).toBeVisible();
  await welcome.evaluate(el => {
    const block = document.createElement('div');
    block.style.cssText = 'height:900px; flex:none';
    const marker = document.createElement('p');
    marker.textContent = 'Start of the welcome panel';
    block.append(marker);
    el.prepend(block);
    const end = document.createElement('p');
    end.textContent = 'End of the welcome panel';
    el.append(end);
  });
  const marker = welcome.getByText('Start of the welcome panel', {exact:true});
  await expect(welcome.getByText('End of the welcome panel', {exact:true})).toBeInViewport({ratio:1});
  await expect(marker).not.toBeInViewport();
  await page.locator('.transcript').evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect(marker).toBeInViewport({ratio:1});
});

test('follows transcript resizes until the reader scrolls up', async ({page,harness,message}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Long transcript']);
  snapshot.status = 'stopped';
  snapshot.messages = Array.from({length:35}, (_, i) => ({id:String(i + 1), role:'user', text:'Message ' + (i + 1)}));
  await openSnapshot(page, harness, snapshot);
  const transcript = page.locator('.transcript');
  const distanceFromEnd = () => fromEnd(transcript);
  await expect(transcript.locator('article')).toHaveCount(35);
  await expect.poll(distanceFromEnd).toBeLessThan(2);
  const {width,height} = page.viewportSize()!;
  await page.setViewportSize({width, height:height - 300});
  await expect.poll(distanceFromEnd).toBeLessThan(2);
  await transcript.evaluate(el => { el.scrollTop = 0; });
  const latest = page.getByRole('button', {name:'Latest message'});
  await expect(latest).toBeVisible();
  await page.setViewportSize({width, height});
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await scrollTop(transcript)).toBe(0);
  await expect(latest).toBeVisible();
  await page.route('**/conversations/' + snapshot.id + '/messages', route =>
    route.fulfill({status:202, json:{id:'36', requestId:route.request().postDataJSON().requestId, messageId:'36.0'}}));
  await sendMessage(page, 'Continue from here.');
  await expect(message).toHaveValue('');
  await expect.poll(distanceFromEnd).toBeLessThan(2);
});

test('docks the new-chat composer on narrow screens', async ({page,harness,isMobile}) => {
  await openWorkspace(page, harness);
  const dock = page.locator('.dock');
  const composer = page.locator('[data-pipal-region="composer"]');
  await expect(composer).toBeVisible();
  const height = page.viewportSize()!.height;
  const bounds = (await dock.boundingBox())!;
  if (isMobile) {
    expect(bounds.y + bounds.height).toBeCloseTo(height, 0);
    const form = (await composer.boundingBox())!;
    expect(height - form.y - form.height).toBeLessThan(80);
  } else {
    expect(height - bounds.y - bounds.height).toBeGreaterThan(40);
  }
});


test('opens lazy workspace dialogs after a fresh load', async ({page,harness,isMobile}) => {
  const dialogs: string[] = [];
  page.on('request', request => {
    if (/\/assets\/(Settings|Routines|SessionDetails)-.*\.js$/.test(request.url())) dialogs.push(request.url());
  });
  await openWorkspace(page, harness);
  const main = await page.locator('script[type="module"]').getAttribute('src');
  expect(main).toMatch(/\/assets\/index-.*\.js$/);
  const script = await page.request.get(new URL(main!, harness.origin).href);
  await expect(script).toBeOK();
  expect(await script.text()).not.toMatch(/@simplewebauthn|WebAuthn is not supported in this browser/);

  const navigation = page.getByRole('button', { name: 'Open navigation' });
  const settingsButton = page.getByRole('button', { name: 'Settings', exact: true });
  if (isMobile) await navigation.click();
  await expect(settingsButton).toBeVisible();
  await page.evaluate(() => new Promise(resolve => requestIdleCallback(resolve)));
  expect(dialogs).toEqual([]);
  await settingsButton.click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(settings.getByText('Pipal v' + pipal.version, { exact: true })).toBeVisible();
  const account = settings.getByRole('tab', { name: 'Account' });
  const extensions = settings.getByRole('tab', { name: 'Extensions' });
  await expect(account).toBeFocused();
  await expect(settings.getByRole('tablist')).toHaveAttribute('aria-orientation', isMobile ? 'horizontal' : 'vertical');
  await account.press(isMobile ? 'ArrowLeft' : 'ArrowUp');
  await expect(extensions).toBeFocused();
  await expect(settings.getByRole('tabpanel', { name: 'Extensions' })).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Sign out' })).toBeHidden();
  await extensions.press(isMobile ? 'ArrowRight' : 'ArrowDown');
  await expect(account).toBeFocused();
  await account.press('End');
  await expect(extensions).toHaveAttribute('aria-selected', 'true');
  await extensions.press('Home');
  await expect(account).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  // The native dialog hides before its close event clears the active panel.
  await expect(page.locator('dialog[aria-labelledby="settings-title"]')).toHaveCount(0);
  await expect(settingsButton).toBeFocused();

  await page.keyboard.press('Meta+k');
  const switcher = page.getByRole('dialog', { name: 'Quick switcher' });
  await expect(switcher.getByRole('combobox')).toBeFocused();
  await expect(switcher.getByRole('group', { name: 'Profiles', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(switcher).toBeHidden();

  const routines = page.getByRole('button', { name: 'All routines', exact: true });
  if (isMobile && !await routines.isVisible()) await navigation.click();
  await routines.click();
  await expect(page.getByRole('dialog', { name: 'All routines' })).toBeVisible();
});

test('sign in, stream, refresh, manage conversation and sign out',async ({page,harness,isMobile}) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(harness.url);
  await expect(page.getByRole('heading',{name:'Open your workspace'})).toBeVisible();
  const logo = page.locator('.mast .brand-mark');
  await expect(logo).toBeVisible();
  await expect(logo).toHaveCSS('background-image', /logo-dark\.svg/);
  expect((await page.request.get(harness.url+'/brand/favicon.svg')).status()).toBe(200);
  await signIn(page, harness.token);
  await expect(page.locator('[data-pipal-region="welcome"]')).toBeVisible();
  await expect(page).toHaveURL(harness.url + '/chats/new');
  await expect(page.getByRole('button', {name:'Conversation starters', exact:true})).toBeVisible();
  await expect(page.getByRole('button', {name:'Explain a concept'})).toBeHidden();
  const composerFooter = page.locator('main footer');
  await expect(composerFooter.getByRole('textbox', {name:'Message', exact:true})).toBeVisible();
  const prompt = ['A sample', '', '| Approach | Details |', '| --- | ---: |', '| SDK | Runs on the backend |',
    '', '[The next step](https://example.org/next).', '', '- [x] Done', '', '![Diagram](https://example.org/diagram.png)', '', '```txt','hello','```','','<button>injected control</button>', 'seeds '.repeat(240)].join('\n');
  await sendMessage(page, prompt);
  await expect(page.getByRole('button',{name:'Stop response', exact:true})).toBeVisible();
  const chat = (await (await page.request.get(harness.url + '/api/v1/conversations')).json())[0];
  await expect(page).toHaveURL(harness.url + '/chats/' + chat.id);
  await page.reload();
  await expect(page.locator('main footer').getByRole('status')).toHaveText(/Connected · idle/, {timeout:15_000});
  await expect(page.locator('article.user')).toHaveCount(1);
  await expect(page.locator('.markdown')).toContainText('Local echo:');
  await expect(page.getByRole('button',{name:'Copy code'})).toHaveCount(1);
  const link = page.locator('.markdown').getByRole('link',{name:'The next step'});
  await expect(link).toHaveAttribute('target','_blank');
  await expect(link).toHaveAttribute('rel','noopener noreferrer');
  await expect(page.locator('.markdown li')).toHaveText('☑ Done');
  await expect(page.locator('.markdown').getByRole('link',{name:'Diagram'})).toHaveAttribute('href','https://example.org/diagram.png');
  await expect(page.locator('.markdown img')).toHaveCount(0);
  const table = page.locator('.markdown table');
  await expect(table.getByRole('cell', { name:'Runs on the backend' })).toHaveCSS('text-align', /right$/);
  const gaps = await table.locator('..').evaluate(el => {
    const rect = el.getBoundingClientRect();
    return [rect.top - el.previousElementSibling!.getBoundingClientRect().bottom,
      el.nextElementSibling!.getBoundingClientRect().top - rect.bottom];
  });
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(12);
  const transcript = page.locator('.transcript');
  expect(await transcript.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(72);
  await transcript.evaluate(element => { element.scrollTop = 0; });
  const latest = page.getByRole('button',{name:'Latest message'});
  await expect(latest).toBeVisible();
  expect(await page.evaluate(() => {
    const root = document.scrollingElement!;
    return root.scrollHeight - root.clientHeight;
  })).toBe(0);
  const jump = (await latest.boundingBox())!;
  if (isMobile) {
    expect(jump.y).toBeGreaterThanOrEqual(await transcript.evaluate(el => el.getBoundingClientRect().bottom));
  } else {
    const thread = transcript.locator('.thread');
    expect(jump.x).toBeGreaterThanOrEqual(await thread.evaluate(el => el.getBoundingClientRect().right));
  }
  await latest.click();
  await expect(latest).toBeHidden();
  expect(await fromEnd(transcript)).toBeLessThan(2);
  await expect(page.locator('.markdown').getByRole('button',{name:'injected control', exact:true})).toHaveCount(0);
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  const history = page.getByRole('navigation', {name:'Conversations'});
  const chatOptions = history.getByRole('button', {name:/^Options for /});
  const actions = history.getByRole('group', {name:'Chat options', exact:true});
  const rename = actions.getByRole('button', {name:'Rename', exact:true});
  await expect(actions).toBeHidden();
  await openChatOptions(chatOptions);
  await rename.click();
  const titleInput = page.getByLabel('Conversation title');
  await expect(titleInput).toBeFocused();
  await titleInput.press('Escape');
  await expect(chatOptions).toBeFocused();
  await openChatOptions(chatOptions);
  await rename.click();
  // The rename arrives as a full SSE snapshot, including the unchanged reply.
  const codeBlock = await page.locator('.markdown pre').elementHandle();
  await titleInput.fill('First run');
  await page.getByRole('button',{name:'Save'}).click();
  await expect(history.getByRole('link',{name:'First run', exact:true})).toBeVisible();
  expect(await codeBlock.evaluate(el => el.isConnected)).toBe(true);
  await openChatOptions(chatOptions);
  await actions.getByRole('button', {name:'Archive', exact:true}).click();
  if (isMobile) await page.getByRole('button', {name:'Close navigation'}).click();
  await expect(page.getByRole('heading',{name:'First run'})).toBeVisible();
  await expect(page.getByLabel('Message',{exact:true})).toBeDisabled();
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  await expect(actions).toBeHidden();
  await openChatOptions(chatOptions);
  await actions.getByRole('button', {name:'Restore', exact:true}).click();
  if (isMobile) await page.getByRole('button', {name:'Close navigation'}).click();
  const message = page.getByLabel('Message',{exact:true});
  await message.fill('Unsent follow-up');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBeTruthy();
  if (isMobile) {
    const menu = page.getByLabel('Open navigation');
    await menu.click();
    await expect(page.getByRole('button',{name:'Close navigation'})).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByRole('button',{name:'Settings',exact:true})).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button',{name:'Close navigation'})).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();
    await menu.click();
  }
  await page.getByRole('button',{name:'New chat'}).click();
  await expect(message).toHaveValue('');
  if (isMobile) await page.getByRole('button',{name:'Open navigation'}).click();
  await page.getByRole('link',{name:'First run',exact:true}).click();
  await expect(message).toHaveValue('Unsent follow-up');
  if (isMobile) await page.getByRole('button',{name:'Open navigation'}).click();
  await expect(page.getByRole('button',{name:'Sign out'})).toHaveCount(0);
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.getByRole('dialog',{name:'Settings',exact:true}).getByRole('button',{name:'Sign out'}).click();
  await expect(page.getByLabel('Access token')).toBeVisible();
  await page.reload();
  await signIn(page, harness.token);
  await expect(message).toHaveValue('');
  expect(errors).toEqual([]);
});

test('keeps the first turn visible while Markdown loads', async ({page,harness,message}) => {
  const release = Promise.withResolvers<void>();
  let requests = 0;
  await page.route(/\/assets\/Markdown-[\w-]+\.js$/, async route => {
    requests++;
    await release.promise;
    await route.continue();
  });
  try {
    await page.goto(harness.url);
    await expect(page.getByLabel('Access token')).toBeVisible();
    expect(requests).toBe(0);
    await signIn(page, harness.token);
    await expect(message).toBeEditable();
    await page.evaluate(() => new Promise(resolve => requestIdleCallback(resolve)));
    expect(requests).toBe(0);

    await message.fill('First **question**');
    // A stale build or a renamed chunk must fail this test, even if the final markup looks right.
    await expect.poll(() => requests).toBe(1);
    await page.getByRole('button', {name:'Send', exact:true}).click();
    await expect(page.locator('article:not(.user) .plain')).toHaveText('Local echo: First **question**');
    await expect(page.locator('article.user[data-message-id]')).toContainText('First **question**');
    await expect(message).toBeFocused();
  } finally { release.resolve(); }
  await expect(page.locator('.markdown strong')).toHaveText('question');
  await expect(page.locator('article.user')).toHaveCount(1);
  await expect(message).toBeFocused();
  expect(requests).toBe(1);
});

test('shows a pending first send immediately and restores the draft on rejection', async ({page,harness,message}) => {
  await openWorkspace(page, harness);
  const create = Promise.withResolvers<void>();
  await page.route('**/api/v1/conversations', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    await create.promise;
    await route.fulfill({ status: 429, json: { error: 'Try again later.' } });
  });
  const text = 'First question';
  await sendMessage(page, text);
  const bubble = page.locator('article.user');
  try {
    await expect(bubble).toContainText(text);
    await expect(bubble.getByRole('status')).toContainText('Sending…');
    await expect(message).toHaveValue('');
    await expect(bubble).not.toHaveAttribute('data-message-id');
  } finally { create.resolve(); }
  await expect(page.getByRole('alert')).toHaveText('Try again later.');
  await expect(bubble).toHaveCount(0);
  await expect(message).toHaveValue(text);
  await expect(message).toBeEditable();
});

test('recovers a missing send update without reposting or duplicating repeated messages', async ({page,harness}) => {
  const [chat] = await seedChats(page.request, harness, ['Silent stream']);
  await silenceFirstStream(page);
  let streams = 0;
  page.on('request', req => { if (req.url().endsWith('/events?delta=1')) streams++; });
  const posts = conversationPosts(page);
  await page.goto(harness.url + '/chats/' + chat.id);
  await expect(page.locator('main footer .connection-status')).toHaveText('Connected · idle');
  const text = 'Same words';
  await sendMessage(page, text);
  const users = page.locator('article.user');
  await expect(users).toContainText(text);
  await expect(users.getByRole('status')).toContainText('Sent');
  await expect(page.locator('.markdown')).toHaveText('Local echo: ' + text);
  await expect(users).toHaveCount(1);
  expect(streams).toBe(2);
  expect(posts).toHaveLength(1);

  // On the healthy stream the second message can arrive before the HTTP response.
  const reply = Promise.withResolvers<void>();
  await page.route('**/conversations/*/messages', async route => {
    const response = await route.fetch();
    await reply.promise;
    await route.fulfill({ response });
  });
  await sendMessage(page, text);
  try {
    await expect(page.locator('.markdown')).toHaveCount(2);
    await expect(users).toHaveCount(2);
    await expect(users.locator('.speaker')).toHaveText(['You','You']);
  } finally { reply.resolve(); }
  await expect(page.getByLabel('Message', {exact:true})).toBeEditable();
  await expect(users).toHaveCount(2);
  expect(streams).toBe(2);
  expect(posts).toHaveLength(2);
});

test('shows reconnecting by the composer and keeps the title on its own line', async ({page,harness}) => {
  const [chat] = await seedChats(page.request, harness, ['Status placement']);
  const { messages } = chat;
  let attempts = 0;
  const restored = Promise.withResolvers<void>();
  await page.route('**/conversations/' + chat.id + '/events?delta=1', async route => {
    if (++attempts === 1) return route.fulfill({status:503, body:'Restarting'});
    if (attempts > 2) return route.fallback();
    await restored.promise;
    return route.fulfill({
      contentType:'text/event-stream',
      body:'retry: 1500\nevent: snapshot\ndata: ' + JSON.stringify({version:1, snapshot:{
        ...chat, messages:[...messages, { id:'fixture', role:'user', text:'Saved message' }]
      }}) + '\n\nevent: delta\ndata: ' + JSON.stringify({version:1, revision:1, edits:[['set', ['partial'], 'Live update']]}) + '\n\n'
    });
  });
  await page.goto(harness.url + '/chats/' + chat.id);
  const status = page.locator('main footer').getByRole('status');
  try {
    await expect(status).toHaveText('Reconnecting…');
    await expect(status).toBeVisible();
  } finally { restored.resolve(); }
  await expect(page.locator('main header').getByRole('heading', {name:chat.title})).toBeVisible();
  await expect(page.locator('main header').getByRole('status')).toHaveCount(0);
  await expect(page.getByText('Live update',{exact:true})).toBeVisible({timeout:10000});
  await expect(page.getByText('Saved message',{exact:true})).toBeVisible();
  await expect(status).toHaveText(/Connected · idle/);
  await expect(status).toHaveCSS('position', 'absolute');
  await expect(status).toHaveCSS('clip-path', 'inset(50%)');
});

test('runs an extension command from the composer and quick switcher', async ({page,harness,message}) => {
  await openWorkspace(page, harness);
  const prefix = 'Help me understand this concept with a concrete example: ';
  await message.fill('/start');
  await page.getByRole('option', {name:/\/starter/}).click();
  await expect(message).toHaveValue(prefix);
  await message.fill('my question');
  await message.press('Control+k');
  const switcher = page.getByRole('dialog', {name:'Quick switcher'});
  await switcher.getByRole('combobox').fill('/starter');
  await switcher.getByRole('option', {name:/\/starter/}).click();
  await expect(message).toHaveValue(prefix + 'my question');
  expect(await (await page.request.get(harness.url + '/api/v1/conversations')).json()).toEqual([]);
});

test('disables and re-enables an installed browser extension in Settings', async ({ page, harness, isMobile, message }) => {
  await openWorkspace(page, harness);
  const starter = page.getByRole('button', {name:'Conversation starters', exact:true});
  const settings = page.getByRole('dialog', {name:'Settings', exact:true});
  const enabled = settings.getByRole('checkbox', {name:'Prompt starters', exact:true});
  const description = 'Insert a prompt in a new chat with the Starters menu or /starter.';
  const apply = settings.getByRole('button', {name:'Reload to apply'});
  async function openSettings() {
    if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
    await page.getByRole('button', {name:'Settings', exact:true}).click();
    await settings.getByRole('tab', {name:'Extensions'}).click();
  }

  await expect(starter).toBeVisible();
  await message.fill('Unsent draft');
  await openSettings();
  const installed = await settings.getByRole('checkbox').count();
  await expect(settings.getByText('Only enable extensions you trust.')).toBeVisible();
  await expect(settings.getByText(`${installed} of ${installed} enabled`)).toBeVisible();
  await expect(enabled).toHaveAccessibleDescription(description);
  await expect(enabled).toBeChecked();
  await settings.getByText(description).click();
  await expect(enabled).not.toBeChecked();
  await expect(settings.getByText(`${installed - 1} of ${installed} enabled`)).toBeVisible();
  await enabled.press('Space');
  await expect(enabled).toBeChecked();
  await expect(apply).toHaveCount(0);
  await enabled.uncheck();
  await apply.click();

  await expect(message).toHaveValue('Unsent draft');
  await expect(starter).toHaveCount(0);
  await message.press('Control+k');
  const switcher = page.getByRole('dialog', {name:'Quick switcher'});
  await switcher.getByRole('combobox').fill('/starter');
  await expect(switcher.getByText('No matches')).toBeVisible();
  await switcher.getByRole('button', {name:'Close quick switcher'}).click();

  await openSettings();
  await expect(enabled).not.toBeChecked();
  await expect(enabled).toHaveAccessibleDescription(description);
  await expect(settings.getByText(`${installed - 1} of ${installed} enabled`)).toBeVisible();
  await expect(apply).toHaveCount(0);
  await enabled.check();
  await apply.click();
  await expect(starter).toBeVisible();
  await message.fill('/start');
  await expect(page.getByRole('option', {name:/\/starter/})).toBeVisible();
});

test('New chat marks an unfinished prompt only while viewing another chat', async ({page,harness,isMobile,message}) => {
  const [other] = await seedChats(page.request, harness, ['Other chat']);
  const newChat = page.getByRole('button', {name:'New chat',exact:true});
  async function openNavigation() {
    if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  }
  async function leaveDraft() {
    await openNavigation();
    await expect(newChat).toHaveAccessibleDescription('');
    await page.getByRole('link', {name:other.title}).click();
    await openNavigation();
  }
  await page.goto(harness.url + '/chats/new');
  await message.fill('Finish this later');
  await leaveDraft();
  await expect(newChat).toHaveAccessibleDescription('Draft');
  await newChat.click();
  await expect(message).toBeFocused();
  await expect(message).toHaveValue('Finish this later');

  await message.fill('   ');
  await leaveDraft();
  await expect(newChat).toHaveAccessibleDescription('');
  await newChat.click();
  await message.fill('');
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
    name:'note.txt', mimeType:'text/plain', buffer:Buffer.from('Note')
  });
  await expect(page.getByRole('button', {name:'Remove note.txt'})).toBeVisible();
  await leaveDraft();
  await expect(newChat.getByText('Draft')).toBeVisible();
  await page.reload();
  await openNavigation();
  await expect(newChat).toHaveAccessibleDescription('Draft');
  await newChat.click();
  await expect(page.getByText('Reattach to send')).toBeVisible();
});

test('restores each draft and retries a lost create or send reply only on request', async ({page,harness,message}) => {
  const [other] = await seedChats(page.request, harness, ['Other chat']);
  const send = page.getByRole('button', {name:'Send', exact:true});
  const file = { name:'note.txt', mimeType:'text/plain', buffer:Buffer.from('File contents') };
  const attach = page.getByLabel('Choose text files, images, or PDFs');
  await page.goto(harness.url + '/chats/' + other.id);
  await message.fill('Keep this separate');
  await page.goto(harness.url + '/chats/new');
  await message.fill('Read the note');
  await attach.setInputFiles(file);
  const api = harness.url + '/api/v1/conversations';
  const created = await loseFirstReply(page, api, 201);
  const posted = await loseFirstReply(page, '**/conversations/*/messages', 202);
  await send.click();
  await expect(page.getByRole('alert')).toHaveText('Could not reach Pipal.');
  await page.reload();
  await expect(message).toHaveValue('Read the note');
  await expect(page.getByText('Reattach to send')).toBeVisible();
  await expect(send).toBeDisabled();
  expect(posted).toEqual([]);
  await page.reload();
  await attach.setInputFiles(file);
  await send.click();
  await expect(page.getByRole('alert')).toHaveText('Could not reach Pipal.');
  await page.reload();
  await expect(page.getByText(/Delivery is unconfirmed/)).toBeVisible();
  expect(posted).toHaveLength(1);
  await attach.setInputFiles(file);
  await send.click();
  await expect(message).toHaveValue('');
  expect(created[0]).not.toHaveProperty('profile');
  expect(created[0]).toMatchObject({ title: 'Read the note', autoTitle: true });
  expect(created).toEqual([created[0], created[0]]);
  expect(posted).toEqual([posted[0], posted[0]]);
  expect(await (await page.request.get(api)).json()).toHaveLength(2);
  const id = new URL(page.url()).pathname.split('/').at(-1);
  const chat: ConversationSnapshot = await (await page.request.get(api + '/' + id)).json();
  expect(chat.messages.filter(item => item.role === 'user')).toHaveLength(1);
  await page.reload();
  await expect(message).toHaveValue('');
  await page.goto(harness.url + '/chats/' + other.id);
  await expect(message).toHaveValue('Keep this separate');
  await message.fill('');
  await page.reload();
  await expect(message).toHaveValue('');
});

test('sends the browser timezone and preserves it across lost-reply retries after a timezone change', async ({page,harness,message}) => {
  await page.addInitScript(() => {
    const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
    Intl.DateTimeFormat.prototype.resolvedOptions = function() {
      return { ...resolvedOptions.call(this), timeZone: sessionStorage.getItem('test-timezone') ?? 'Asia/Kolkata' };
    };
  });
  await openWorkspace(page, harness);
  const send = page.getByRole('button', {name:'Send', exact:true});
  const posted = await loseFirstReply(page, harness.url + '/api/v1/conversations', 201);
  await message.fill('Every morning at 9 AM.');
  await send.click();
  await expect(page.getByRole('alert')).toHaveText('Could not reach Pipal.');
  expect(posted[0].firstMessage?.timezone).toBe('Asia/Kolkata');
  await page.evaluate(() => sessionStorage.setItem('test-timezone', 'America/New_York'));
  await page.reload();
  await expect(page.getByText(/Delivery is unconfirmed/)).toBeVisible();
  await send.click();
  await expect(message).toHaveValue('');
  expect(posted).toEqual([posted[0], posted[0]]);
  await expect(page.locator('article.user')).toHaveCount(1);
  const next = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/messages'));
  await message.fill('What time is it here?');
  await send.click();
  const sent = (await next).postDataJSON();
  expect(sent.timezone).toBe('America/New_York');
  expect(sent.requestId).not.toBe(posted[0].requestId);
});

test('keeps an in-flight follow-up locked while recovering a first receipt', async ({page,harness,isMobile,message}) => {
  await openWorkspace(page, harness);
  const title = 'First question';
  const posted = await loseFirstReply(page, harness.url + '/api/v1/conversations', 201);
  await sendMessage(page, title);
  await expect(page.getByText('Delivery is unconfirmed. Check recent chats before retrying.')).toBeVisible();
  await page.reload();
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  await page.getByRole('link', {name:title, exact:true}).click();
  await expect(page.locator('.markdown')).toHaveText('Local echo: ' + title);
  const reply = Promise.withResolvers<void>();
  await page.route('**/conversations/*/messages', async route => {
    await reply.promise;
    await route.fulfill({status:429, json:{error:'Try later.'}});
  });
  try {
    const request = page.waitForRequest('**/conversations/*/messages');
    await sendMessage(page, 'Follow-up');
    await request;
    await page.goBack();
    await expect(message).toHaveValue(title);
    await page.getByRole('button', {name:'Send', exact:true}).click();
    await expect(page.locator('.markdown')).toHaveText('Local echo: ' + title);
    expect(posted).toHaveLength(2);
    await expect(message).not.toBeEditable();
  } finally { reply.resolve(); }
  await expect(page.getByRole('alert')).toHaveText('Try later.');
  await expect(message).toHaveValue('Follow-up');
});

test('omits the browser timezone when detection is unavailable', async ({page,harness,message}) => {
  await page.addInitScript(() => {
    Intl.DateTimeFormat.prototype.resolvedOptions = () => { throw new Error('Timezone unavailable'); };
  });
  await openWorkspace(page, harness);
  const request = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/conversations'));
  await sendMessage(page, 'Hello.');
  expect((await request).postDataJSON().firstMessage).not.toHaveProperty('timezone');
  await expect(page.locator('.markdown')).toHaveText('Local echo: Hello.');

  await message.fill('/schedule');
  await page.getByRole('option', { name: /\/schedule/ }).click();
  const zone = page.getByLabel('Timezone');
  await expect(zone).toHaveValue('');
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('Choose a timezone.');
  await page.getByLabel('Local date and time').fill(new Date(Date.now() + 3600_000).toISOString().slice(0, 16));
  await zone.fill('UTC');
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Next');
});

test('can send a draft when tab storage is full', async ({page,harness,message}) => {
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (this === sessionStorage && key.startsWith('pipal.draft:') && value.includes('Keep working')) {
        throw new DOMException('Full', 'QuotaExceededError');
      }
      write.call(this, key, value);
    };
  });
  await openWorkspace(page, harness);
  const stored = () => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('pipal.draft:')));
  await message.fill('Earlier draft');
  expect(await stored()).toHaveLength(1);
  await message.fill('Keep working');
  const warning = page.getByText('This browser could not save your draft for reload.');
  await expect(warning).toBeVisible();
  expect(await stored()).toHaveLength(0);
  const canLeave = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await canLeave()).toBe(false);
  await page.getByRole('button', {name:'Send', exact:true}).click();
  await expect(page.locator('article.user')).toContainText('Keep working');
  await expect(message).toHaveValue('');
  await expect(warning).toHaveCount(0);
  expect(await canLeave()).toBe(true);
});

test('switches prompt starters, restores edits after reload and sends the draft once', async ({page,harness,message}) => {
  await openWorkspace(page, harness);
  const starters = page.getByRole('group', {name:'Conversation starters'});
  const showStarters = page.getByRole('button', {name:'Conversation starters', exact:true});
  async function choose(name: string) {
    await showStarters.click();
    await starters.getByRole('button', {name}).click();
  }
  const review = 'Review this patch and highlight the most consequential issues: ';
  await choose('Review a patch');
  await expect(message).toBeFocused();
  await expect(message).toHaveValue(review);
  const body = 'The parser reads one line.\n\nIt accepts blank lines.';
  await message.fill(body);
  await choose('Explain a concept');
  await expect(message).toHaveValue('Help me understand this concept with a concrete example: ' + body);
  const testPrompt = 'Suggest test cases for the edge conditions in this code: ' + body;
  for (let i = 0; i < 2; i++) {
    await choose('Find test gaps');
    await expect(message).toHaveValue(testPrompt);
  }
  await expect(message).toBeFocused();

  const edited = testPrompt.replace('the edge conditions', 'missing input');
  await message.fill(edited);
  await choose('Review a patch');
  const text = review + edited;
  await expect(message).toHaveValue(text);
  await expect(page).toHaveURL(harness.url + '/chats/new');
  const api = harness.url + '/api/v1/conversations';
  expect(await (await page.request.get(api)).json()).toEqual([]);
  await page.reload();
  await expect(message).toHaveValue(text);
  await page.getByRole('button', {name:'Send', exact:true}).click();
  await expect(page.locator('.markdown')).toHaveText('Local echo: ' + text);
  await page.reload();
  await expect(page.locator('article.user .plain')).toHaveText(text);
  await expect(message).toHaveValue('');
  const id = new URL(page.url()).pathname.split('/').pop();
  const snapshot: ConversationSnapshot = await (await page.request.get(api + '/' + id)).json();
  expect(snapshot.messages[0].text).toBe(text);
});

test('preserves the end of an oversized paste until the user shortens it', async ({page,harness,message}) => {
  const [chat] = await seedChats(page.request, harness, ['Review']);
  const path = '/api/v1/conversations/' + chat.id;
  const posts = conversationPosts(page);
  const send = page.getByRole('button', { name:'Send', exact:true });
  const text = 'x'.repeat(messageLimit) + 'DO NOT RELEASE.';
  await page.goto(harness.url + '/chats/' + chat.id);
  await page.context().grantPermissions(['clipboard-write']);
  await message.fill('Pending review');
  await page.evaluate(() => navigator.clipboard.writeText('x\n'.repeat(524288)));
  await message.press('ControlOrMeta+v');
  const warning = page.getByRole('dialog', { name: 'Too much text' });
  await expect(warning).toBeVisible();
  await expect(message).toHaveValue('Pending review');
  await page.keyboard.press('Escape');
  await expect(message).toBeFocused();
  await message.selectText();
  await page.evaluate(value => navigator.clipboard.writeText(value), text);
  await message.press('ControlOrMeta+v');
  expect((await message.inputValue()).endsWith('DO NOT RELEASE.')).toBe(true);
  await expect(page.getByRole('alert')).toContainText('15 characters over');
  await expect(send).toBeDisabled();
  await message.press('ControlOrMeta+Enter');
  await page.reload();
  await expect(message).toHaveValue(text);
  await expect(send).toBeDisabled();
  expect(posts).toHaveLength(0);

  const corrected = text.slice(-messageLimit);
  await message.fill(corrected);
  await expect(page.getByRole('alert')).toHaveCount(0);
  const accepted = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(path + '/messages'));
  await send.click();
  expect((await accepted).ok()).toBe(true);
  await expect(message).toHaveValue('');
  const saved: ConversationSnapshot = await (await page.request.get(harness.url + path)).json();
  expect(saved.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual([corrected]);
  expect(posts.filter(url => url.endsWith('/messages'))).toHaveLength(1);
});

test('counts the prompt and attached text against the same message limit', async ({page,harness}) => {
  await openWorkspace(page, harness);
  const file = { name: 'notes.txt', text: 'x'.repeat(messageLimit - 100) };
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
    name: file.name, mimeType: 'text/plain', buffer: Buffer.from(file.text)
  });
  await expect(page.getByRole('button', {name:'Remove notes.txt'})).toBeVisible();
  const message = page.getByLabel('Message', {exact:true});
  const send = page.getByRole('button', {name:'Send', exact:true});
  const remaining = messageLimit - formatMessageText('x', [file]).length;
  await message.fill('x'.repeat(remaining + 1));
  await expect(send).toBeEnabled();
  await message.press('x');
  await expect(send).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('1 character over');
  await message.clear();
  await expect(send).toBeEnabled();
});

test('sends a text diff to the model and keeps its contents collapsed in chat after reload', async ({page,harness}) => {
  await openWorkspace(page, harness);
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', {name:'Attach files'}).click();
  await (await chooser).setFiles({name:'binary.diff', mimeType:'text/plain', buffer:Buffer.from([0xff, 0x00])});
  await expect(page.getByRole('alert')).toContainText(/text|binary|UTF-8/i);

  const patch = '@@ -1 +1 @@\n-return 41;\n+return 42;\n';
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles([
    {name:'fix.diff', mimeType:'text/x-diff', buffer:Buffer.from(patch)},
    {name:'notes.txt', mimeType:'text/plain', buffer:Buffer.from('Discard this note.')}
  ]);
  await page.getByRole('button', {name:'Remove notes.txt', exact:true}).click();
  await expect(page.getByRole('button', {name:'Remove fix.diff', exact:true})).toBeVisible();
  const prompt = 'Review this patch.';
  const composer = page.getByLabel('Message', {exact:true});
  await composer.fill(prompt);
  await page.getByRole('button', {name:'Send', exact:true}).click();
  await expect(page.locator('.markdown')).toContainText('+return 42;');
  await expect(page.locator('main footer').getByRole('status')).toHaveText(/Connected · idle/);
  await expect(composer).toHaveValue('');
  await expect(page.getByRole('list', {name:'Attached files'})).toBeHidden();

  const bubble = page.locator('article.user');
  const file = bubble.locator('summary').filter({hasText:'fix.diff'});
  const contents = bubble.getByText(patch.trim(), {exact:true});
  await expect(bubble.getByText(prompt, {exact:true})).toBeVisible();
  await expect(file).toBeVisible();
  await expect(contents).toBeHidden();
  await file.click();
  await expect(contents).toBeVisible();
  await page.reload();
  await expect(file).toBeVisible();
  await expect(contents).toBeHidden();
  await expect(bubble.getByText(prompt, {exact:true})).toBeVisible();

  const fullText = prompt + '\n\nFile: fix.diff\n' + patch;
  const copied = await captureClipboard(page);
  await bubble.getByRole('button', {name:'Copy message'}).click();
  await expect.poll(copied).toBe(fullText);

  const id = new URL(page.url()).pathname.split('/').pop();
  const snapshot: ConversationSnapshot = await (await page.request.get(harness.url + '/api/v1/conversations/' + id)).json();
  const [user, assistant] = snapshot.messages;
  expect(user.text).toBe(prompt);
  expect(user.attachments).toEqual([{name:'fix.diff', text:patch}]);
  expect(assistant.text).toBe('Local echo: ' + prompt + '\n\nFile: "fix.diff"\n<file>\n' + patch + '\n</file>');
});

test('keeps File: lines in ordinary message text', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['README discussion']);
  const text = 'Review this text.\n\nFile: README.md\n' + 'Archiving guide\n'.repeat(100) + 'End.';
  snapshot.messages = [{id:'1', role:'user', text}];
  await openSnapshot(page, harness, snapshot);
  await expect(page.locator('article.user .plain')).toHaveText(text);
  await expect(page.locator('article.user .text-file')).toHaveCount(0);
});

test('keeps the instruction and image together when pasting over a selection', async ({page,harness,message}) => {
  await openWorkspace(page, harness);
  await page.context().grantPermissions(['clipboard-write']);
  await message.fill('Compare [columns] in this chart.');
  await message.evaluate(async field => {
    (field as HTMLTextAreaElement).setSelectionRange(8, 17);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 12;
    const png = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!)));
    await navigator.clipboard.write([new ClipboardItem({'image/png':png, 'text/plain':'only 2025'})]);
  });
  await message.press('ControlOrMeta+v');
  await expect(page.getByRole('list', {name:'Attached files'}).locator('img')).toHaveJSProperty('naturalWidth', 12);
  await expect(message).toHaveValue('Compare only 2025 in this chart.');
  const submitted = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/messages'));
  await page.getByRole('button', {name:'Send', exact:true}).click();
  expect((await submitted).postDataJSON()).toMatchObject({
    text:'Compare only 2025 in this chart.', attachments:[expect.any(String)]
  });
});

async function pasteImage(message: Locator) {
  await message.evaluate(async textarea => {
    const canvas = document.createElement('canvas');
    canvas.width = 2400;
    canvas.height = 540;
    canvas.getContext('2d')!.fillRect(0, 0, 480, 270);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!)));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([blob], 'clipboard.png', {type:'image/png'}));
    textarea.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
  });
}

test('previews and removes a pasted image without uploading or sending', async ({page,harness,message}) => {
  await openWorkspace(page, harness);
  await message.fill('Unsent draft');
  const posts: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
  await pasteImage(message);
  const trigger = page.getByRole('button', {name:'Preview clipboard.png'});
  await trigger.press('Enter');
  const dialog = page.getByRole('dialog', {name:'Preview clipboard.png'});
  const image = dialog.getByRole('img', {name:'clipboard.png'});
  await expect(dialog.getByRole('button', {name:'Close preview'})).toBeFocused();
  await expect(image).toHaveAttribute('src', /^blob:/);
  await expect(image).toBeInViewport({ratio:1});
  expect((await image.boundingBox())!.width).toBeGreaterThan(200);
  await image.drop({files:{name:'extra.txt', mimeType:'text/plain', buffer:Buffer.from('extra')}});
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.getByRole('button', {name:'Remove clipboard.png'}).click();
  await expect(page.getByRole('list', {name:'Attached files'})).toHaveCount(0);
  await expect(page.getByRole('button', {name:'Attach files'})).toBeFocused();
  await expect(message).toHaveValue('Unsent draft');
  expect(posts).toEqual([]);
});

test('cancels a transfer before sending, then retries only the unfinished file', async ({page,harness,message,isMobile}) => {
  await openWorkspace(page, harness);
  await message.fill('Compare these');
  await pasteImage(message);
  await pasteImage(message);
  const previews = page.getByRole('button', {name:'Preview clipboard.png'});
  await expect(previews).toHaveCount(2);
  let transfers = 0, submissions = 0;
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/uploads', async route => {
    if (++transfers !== 2) return route.continue();
    await release.promise;
    await route.abort();
  });
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/messages')) submissions++;
  });
  const send = page.getByRole('button', {name:'Send', exact:true});
  try {
    await send.click();
    await expect.poll(() => transfers).toBe(2);
    await expect(page.getByText('Uploading… 1 of 2 complete')).toBeVisible();
    const cancel = page.getByRole('button', {name:'Cancel upload'});
    if (isMobile) {
      const { x, y, width, height } = (await cancel.boundingBox())!;
      const tap = () => page.touchscreen.tap(x + width / 2, y + height / 2);
      await tap();
      await tap();
    } else {
      await cancel.press('Enter');
      await expect(cancel).toHaveCount(0);
      await expect(message).not.toBeFocused();
      await page.keyboard.press('Enter');
    }
    await expect(send).toBeEnabled();
    await expect(message).toBeEditable();
    await expect(message).toHaveValue('Compare these');
    await expect(previews).toHaveCount(2);
    await expect(cancel).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(submissions).toBe(0);
  } finally { release.resolve(); }
  await send.click();
  await expect(page.getByRole('list', {name:'Message attachments'})).toBeVisible();
  expect(transfers).toBe(3);
  expect(submissions).toBe(1);
});

test('keeps a Cancel press with its original upload across Back', async ({page,harness,isMobile,message}) => {
  const [first, second] = await seedChats(page.request, harness, ['First chat', 'Second chat']);
  await page.goto(harness.url + '/chats/' + first.id);
  // Build the history before sending. Sidebar links are disabled during uploads.
  for (const chat of [second, first]) {
    if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
    await page.getByRole('link', {name:chat.title}).click();
    await expect(page.getByRole('heading', {name:chat.title})).toBeVisible();
  }
  const cancel = page.getByRole('button', {name:'Cancel upload'});
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/uploads', async route => {
    await release.promise;
    await route.abort();
  });
  try {
    for (const chat of [first, second]) {
      if (chat === second) await page.goBack();
      await expect(page.getByRole('heading', {name:chat.title})).toBeVisible();
      await message.fill(chat.title);
      await pasteImage(message);
      await page.getByRole('button', {name:'Send', exact:true}).click();
      await expect(cancel).toBeVisible();
    }
    await cancel.dispatchEvent('pointerdown');
    await page.goBack();
    await expect(page.getByRole('heading', {name:first.title})).toBeVisible();
    await cancel.dispatchEvent('click', {detail:1});
    await page.goForward();
    await expect(message).toHaveValue(second.title);
    await expect(message).toBeEditable();
    await page.goBack();
    await expect(page.getByRole('heading', {name:first.title})).toBeVisible();
    await expect(cancel).toBeVisible();
  } finally { release.resolve(); }
});

test('sends pasted images and a PDF, retries by reference and reopens originals after reload', async ({page,harness,message}) => {
  const documentPage = await page.context().newPage();
  await documentPage.setContent('<h1>A report about pears</h1>');
  const pdf = await documentPage.pdf();
  await documentPage.close();

  await openWorkspace(page, harness);
  await pasteImage(message);
  const chips = page.getByRole('list', {name:'Attached files'});
  await expect(chips.locator('img')).toHaveJSProperty('naturalWidth', 2400);
  const note = {name:'note.txt', mimeType:'text/plain', buffer:Buffer.from('Pear target: 57')};
  const picker = page.getByLabel('Choose text files, images, or PDFs');
  await picker.setInputFiles([note, {name:'pear report.pdf', mimeType:'application/pdf', buffer:pdf}]);
  await expect(chips).toContainText('Page text and images');
  let uploads = 0;
  const downloads: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/v1/uploads')) uploads++;
    if (request.method() === 'GET' && request.url().includes('/api/v1/uploads/')) downloads.push(request.url());
  });
  const submissions: {text:string; requestId:string; attachments:unknown[]}[] = [];
  await page.route('**/conversations/*/messages', async route => {
    submissions.push(route.request().postDataJSON());
    if (submissions.length === 1) await route.fulfill({status:503, json:{error:'Please retry.'}});
    else await route.continue();
  });
  const send = page.getByRole('button', {name:'Send', exact:true});
  await send.click();
  await expect(page.getByRole('alert')).toHaveText('Please retry.');
  await page.reload();
  await expect(chips.locator('img')).toHaveJSProperty('naturalWidth', 2400);
  const restored = await chips.locator('img').evaluate(image => (image as HTMLImageElement).src);
  expect(restored).toContain('/api/v1/uploads/');
  await chips.getByRole('button', {name:'Preview clipboard.png'}).click();
  const dialog = page.getByRole('dialog', {name:'Preview clipboard.png'});
  await expect(dialog.getByRole('img')).toHaveJSProperty('src', restored);
  await expect(dialog.getByRole('img')).toHaveJSProperty('naturalWidth', 2400);
  await dialog.getByRole('button', {name:'Close preview'}).click();
  await expect(chips.locator('img')).toHaveJSProperty('src', restored);
  expect(downloads).toEqual([restored]);
  await picker.setInputFiles(note);
  await send.click();
  await expect(page.locator('.markdown')).toHaveText(/clipboard\.png[\s\S]*Pear target: 57[\s\S]*A report about pears/);
  expect(uploads).toBe(2);
  expect(submissions).toHaveLength(2);
  expect(submissions[0].text).toBe('');
  expect(submissions[0].attachments).toEqual([expect.any(String), { name: 'note.txt', text: 'Pear target: 57' }, expect.any(String)]);
  expect(submissions[1]).toEqual(submissions[0]);

  await page.reload();
  const received = page.getByRole('list', {name:'Message attachments'});
  await expect(received.locator('a, summary')).toHaveText(['clipboard.png', 'note.txt', 'pear report.pdf']);
  await expect(received.getByRole('link', {name:'clipboard.png'})).toBeVisible();
  await expect(received.locator('img')).toHaveJSProperty('naturalWidth', 2400);
  await expect(received.getByText('Resized from 2400×540 to 2000×450 px')).toBeVisible();
  const documentLink = received.getByRole('link', {name:'pear report.pdf'});
  await expect(documentLink).toBeVisible();
  const original = await page.request.get(new URL((await documentLink.getAttribute('href'))!, harness.url).href);
  expect(original.headers()['content-type']).toContain('application/pdf');
  expect(await original.body()).toEqual(pdf);
});

test('explains image support and PDF text mode on a text-only model', async ({page,harness}) => {
  await page.route('**/api/v1/models', async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({response});
    const models = (await response.json()) as {supportsImages:boolean}[];
    await route.fulfill({response, json:models.map(model => ({...model, supportsImages:false}))});
  });
  await openWorkspace(page, harness);
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles([
    {name:'photo.png', mimeType:'image/png', buffer:Buffer.from('placeholder')},
    {name:'plan.pdf', mimeType:'application/pdf', buffer:Buffer.from('%PDF-placeholder')}
  ]);
  await expect(page.getByText('Page text only', {exact:true})).toBeVisible();
  await expect(page.getByText(/Choose an image-capable model/)).toBeVisible();
  const send = page.getByRole('button', {name:'Send', exact:true});
  await expect(send).toBeDisabled();
  await page.getByRole('button', {name:'Remove photo.png'}).click();
  await expect(send).toBeEnabled();
});

test('opens a shared chat after sign-in and restores chat and archive views through history', async ({page,request,harness,isMobile}) => {
  // A separate session seeds the chats so the shared link opens signed out.
  const [shared, recent] = await seedChats(request, harness, ['Release plan', 'Release notes']);
  const url = harness.url + '/chats/' + shared.id;
  await page.goto(url);
  await signIn(page, harness.token);
  await expect(page.getByRole('heading', {name:shared.title})).toBeVisible();
  await expect(page).toHaveURL(url);
  const openNav = page.getByRole('button', {name:'Open navigation'});
  if (isMobile) await openNav.click();
  const row = page.getByRole('link', {name:recent.title});
  const recentUrl = harness.url + '/chats/' + recent.id;
  await expect(row).toHaveAttribute('href', new URL(recentUrl).pathname);
  await row.click();
  await expect(page).toHaveURL(recentUrl);
  await expect(page.getByRole('heading', {name:recent.title})).toBeVisible();

  if (isMobile) await openNav.click();
  const archiveFilter = page.getByRole('button', {name:'Archived', exact:true});
  await archiveFilter.click();
  await expect(page).toHaveURL(recentUrl + '?view=archived');
  await page.reload();
  await page.getByRole('heading', {name:recent.title}).dblclick();
  const editor = page.getByRole('textbox', {name:'Conversation title'});
  await editor.fill('Unfinished rename');
  if (isMobile) await openNav.click();
  await expect(page.getByRole('button', {name:'Back to recent', exact:true})).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(recentUrl);
  await expect(editor).toHaveValue('Unfinished rename');
  await page.goBack();
  await expect(page.getByRole('heading', {name:shared.title})).toBeVisible();
  await expect(page).toHaveURL(url);
  await page.goForward();
  await expect(page.getByRole('heading', {name:recent.title})).toBeVisible();
  await expect(page).toHaveURL(recentUrl);

  await page.goto(harness.url + '/index.html');
  await expect(page).toHaveURL(recentUrl);
  await expect(page.getByRole('heading', {name:recent.title})).toBeVisible();

  await page.goto(harness.url + '/chats/new');
  await expect(page).toHaveURL(harness.url + '/chats/new');
  await expect(page.getByRole('textbox', {name:'Message', exact:true})).toBeVisible();
  await page.goto(harness.url + '/chats/00000000-0000-4000-8000-000000000000');
  await expect(page.getByRole('alert')).toContainText(/conversation not found/i);
  await expect(page).toHaveURL(harness.url + '/chats/new');
});

for (const operation of ['messages', 'history']) {
  test(`leaving a chat with a pending ${operation} request keeps the other composer usable`, async ({page,harness,isMobile,message}) => {
    const [first, second] = await seedChats(page.request, harness, ['First chat', 'Second chat']);
    if (operation === 'history') {
      second.before = 2;
      second.messages = [{ id: '3.0', role: 'user', text: 'Most recent entry' }];
      await streamSnapshot(page, second);
    }
    await page.goto(harness.url + '/chats/' + first.id);
    await message.fill('First draft');
    if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
    await page.getByRole('link', {name:second.title}).click();
    await expect(page.getByRole('heading', {name:second.title})).toBeVisible();

    const path = '**/conversations/' + second.id + '/' + operation + '*';
    const release = Promise.withResolvers<void>();
    await page.route(path, async route => {
      await release.promise;
      await route.fulfill({status:503, json:{error:'Second chat failure'}});
    });
    const requested = page.waitForRequest(path);
    try {
      if (operation === 'messages') await sendMessage(page, 'Second draft');
      else await page.getByRole('button', {name:'Load earlier messages'}).click();
      await requested;
      if (operation === 'messages') await page.goBack();
      else {
        await expect(message).toBeEditable();
        await message.fill('Second draft');
        await expect(page.getByRole('button', {name:'Loading earlier messages…'})).toBeDisabled();
        if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
        await page.getByRole('link', {name:first.title}).click();
      }
      await expect(page.getByRole('heading', {name:first.title})).toBeVisible();
      await expect(message).toHaveValue('First draft');
      await expect(message).toBeEditable();
      if (operation === 'messages') {
        // Returning to the same in-flight send must not allow a duplicate submission.
        await page.goForward();
        await expect(page.getByRole('heading', {name:second.title})).toBeVisible();
        await expect(message).not.toBeEditable();
        await page.goBack();
        await expect(message).toHaveValue('First draft');
      }
      await message.fill('Edited independently');
    } finally {
      release.resolve();
    }
    await page.unrouteAll({behavior:'wait'});
    await expect(message).toHaveValue('Edited independently');
    await expect(page.getByRole('alert')).toHaveCount(0);
    if (operation === 'messages') await page.goForward();
    else await page.goBack();
    await expect(message).toHaveValue('Second draft');
    await expect(message).toBeEditable();
  });
}

test('reads a live delegated transcript from one stream and checks the session when it fails', async ({page,harness}) => {
  const [parent, child] = await seedChats(page.request, harness, ['Review a patch', 'Check caching']);
  parent.delegations = [{conversationId:child.id, assignmentId:'97', title:child.title, status:'running'}];
  const path = harness.url + '/api/v1/conversations/' + child.id;
  await expect(await page.request.post(path + '/messages', {
    headers:{Origin:harness.origin}, data:{requestId:'cache', text:'Check the new cache.'}
  })).toBeOK();
  const stream = path + '/events?delta=1';
  const requests: string[] = [];
  let expired = false;
  await page.route(url => url.href === path || url.href === stream, route => {
    requests.push(route.request().url());
    return expired ? route.fulfill({status:401, json:{error:'Session expired.'}}) : route.continue();
  });
  await openSnapshot(page, harness, parent);
  const toggle = page.getByRole('button', {name:/Check caching transcript/});
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(requests).toEqual([]);
  await toggle.click();
  await expect(page.getByText('Check the new cache.', {exact:true})).toBeVisible();
  expect(requests).toEqual([stream]);
  const closed = page.waitForEvent('requestfailed', req => req.url() === stream);
  await toggle.click();
  expect((await closed).failure()?.errorText).toMatch(/abort/i);

  expired = true;
  await toggle.click();
  await expect(page.getByLabel('Access token')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Session expired.');
  expect(requests.filter(url => url === path)).toHaveLength(1);
});

test('opens a live delegated transcript and keeps it readable after completion and reload', async ({page,harness}) => {
  const [parent] = await seedChats(page.request, harness, ['Review a patch']);
  const delegation = {conversationId:'98765', assignmentId:'97', title:'Review the patch', status:'running' as const};
  const child: ConversationSnapshot = {
    ...parent, id:delegation.conversationId, status:'running',
    partial:'Reading the patch.', messages:[{id:'10', role:'user', text:'Check the new cache.'}]
  };
  parent.status = 'running';
  parent.liveTools = [];
  parent.delegations = [delegation];
  let reads = 0;
  let loadFailure = true;
  await streamSnapshot(page, parent);
  await streamSnapshot(page, child);
  await page.route('**/conversations/' + child.id + '/events?delta=1', route =>
    loadFailure ? route.fulfill({status:503, body:'Restarting'}) : route.fallback());
  await page.route('**/conversations/' + child.id, route => {
    reads++;
    return loadFailure
      ? route.fulfill({status:503, json:{error:'Transcript temporarily unavailable.'}})
      : route.fulfill({json:child});
  });
  await page.goto(harness.url);
  const toggle = page.getByRole('button', {name:/Review the patch transcript/});
  const transcript = page.getByRole('region', {name:'Review the patch transcript'});
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(reads).toBe(0);
  await toggle.click();
  await expect(transcript.getByRole('alert')).toContainText('Transcript temporarily unavailable.');
  expect(reads).toBe(1);
  loadFailure = false;
  await transcript.getByRole('button', {name:'Retry'}).click();
  await expect(transcript.getByText('Reading the patch.')).toBeVisible();
  child.partial = 'Checking invalidation.';
  await expect(transcript.getByText('Checking invalidation.')).toBeVisible();
  child.partial = '';
  child.status = 'idle';
  child.messages.push({id:'11', role:'assistant', text:'Clear the cache on writes.'});
  parent.status = 'idle';
  const artifacts = [{id:'31', conversationId:delegation.conversationId, title:'Cache demo'}];
  parent.messages = [{id:'2', role:'tool', name:'wait_delegate', text:'Clear the cache on writes.', delegation:{...delegation, status:'completed', artifacts}}];
  parent.delegations = [{...delegation, status:'completed', artifacts}];
  await expect(toggle).toContainText('completed');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(transcript.getByText('Clear the cache on writes.')).toBeVisible();
  await expect(transcript.getByRole('textbox')).toHaveCount(0);
  const card = page.getByRole('region', {name:'Cache demo'});
  await expect(card.getByRole('link', {name:'Download HTML'}))
    .toHaveAttribute('href', new RegExp('/conversations/' + delegation.conversationId + '/artifacts/31/download$'));
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(card).toBeVisible();
  await toggle.click();
  await expect(transcript.getByText('Check the new cache.')).toBeVisible();
  await expect(transcript.getByText('Clear the cache on writes.')).toBeVisible();
});

test('keeps the model, approval mode and steering controls readable on narrow screens', async ({page,harness,message}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Review a change']);
  snapshot.status = 'running';
  snapshot.model = 'provider/a-long-model-name';
  snapshot.location = 'ssh';
  snapshot.project = 'pipal-scratch';
  snapshot.yolo = true;
  snapshot.steering = {inputId:'1', queued:[]};
  snapshot.contextWindow = {used:1000, limit:1000, source:'reported'};
  await page.route('**/api/v1/conversations', route => route.fulfill({json:[snapshot]}));
  await openSnapshot(page, harness, snapshot);
  await message.fill('Use bullets.');
  const chip = page.locator('.runtime-chip');
  await expect(chip.locator('.yolo')).toBeVisible();
  const workspace = page.locator('.workspace-chip');
  await expect(workspace).toHaveAccessibleName('Workspace, SSH machine · pipal-scratch');
  for (const width of [320, 412]) {
    await page.setViewportSize({width, height:760});
    await expect(workspace).toHaveText('SSH · pipal-scratch', {useInnerText:true});
    await expect(page.getByRole('button', {name:'Steer', exact:true})).toBeInViewport({ratio:1});
    await expect(page.getByRole('button', {name:'Stop response', exact:true})).toBeInViewport({ratio:1});
    expect(await chip.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect((await chip.locator('.model').boundingBox())!.width).toBeGreaterThan(44);
    expect(await page.locator('.controls').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});

test('keeps successful commands on one line with their output and arguments available', async ({page,harness,isMobile}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Check commands']);
  const command = 'rg -n search ' + 'src/long-path/'.repeat(15);
  const call = {id:'bash-call', name:'bash', arguments:JSON.stringify({command})};
  snapshot.messages = [
    {id:'1', role:'assistant', text:'', calls:[call]},
    {id:'2', role:'tool', name:call.name, callId:call.id, text:'First result\nLast result\n});'},
    {id:'3', role:'assistant', text:'Done.'}
  ];
  await openSnapshot(page, harness, snapshot);
  const row = page.locator('.tool-activity');
  const summary = row.locator(':scope > summary');
  await expect(summary).toHaveAccessibleName(/bash · completed/);
  await expect(summary.locator('.success')).toBeVisible();
  await expect(summary.locator('.preview')).toHaveText('Last result');
  const line = summary.locator('.milestone');
  expect(await line.evaluate(el => el.scrollWidth > el.clientWidth && el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)))).toBe(true);
  const name = page.locator('.thread > article .assistant-name');
  const response = page.locator('.markdown');
  if (isMobile) {
    expect((await name.boundingBox())!.y).toBeLessThan((await response.boundingBox())!.y);
  } else {
    expect(await name.evaluate(el => el.getBoundingClientRect().right)).toBeLessThan((await response.boundingBox())!.x);
  }
  await summary.press('Enter');
  await expect(row.locator(':scope > pre')).toHaveText('First result\nLast result\n});');
  await row.locator('.arguments summary').click();
  await expect(row.locator('.arguments pre')).toContainText(command);
  await summary.press('Space');
  await expect(row).not.toHaveAttribute('open');
  await expect(summary.locator('.success')).toBeVisible();
});

test('groups consecutive tool rounds and starts a new row after assistant prose', async ({page,harness,isMobile}) => {
  const [snapshot] = await seedChats(page.request, harness, ['System health']);
  const calls = ['system_overview', 'top_processes', 'top_processes'].map((name, index) => ({
    id:'call-' + index, name, arguments:'{}'
  }));
  snapshot.messages = [
    {id:'1', role:'user', text:'How is my system looking?'},
    {id:'2', role:'assistant', text:'', calls:[calls[0]]},
    {id:'3', role:'tool', name:calls[0].name, callId:calls[0].id, text:'System ready'},
    {id:'4', role:'assistant', text:'', calls:[calls[1]]},
    {id:'5', role:'tool', name:calls[1].name, callId:calls[1].id, text:'Process lookup timed out', failed:true},
    {id:'6', role:'assistant', text:'I’ll retry the process lookup.', calls:[calls[2]]},
    {id:'7', role:'tool', name:calls[2].name, callId:calls[2].id, text:'No busy processes'}
  ];
  await openSnapshot(page, harness, snapshot);

  const group = page.locator('.tool-group');
  const toggle = group.locator(':scope > summary');
  await expect(toggle).toContainText('2 tool calls');
  await expect(toggle).toContainText('1 failed');
  await expect(group).not.toHaveAttribute('open');
  const speakers = page.locator('.thread .speaker').filter({hasText:'Pipal'});
  await expect(speakers).toHaveCount(1);
  await expect(page.getByText('I’ll retry the process lookup.', {exact:true})).toBeVisible();
  await expect(page.getByText('No busy processes', {exact:true}).first()).toBeVisible();

  await toggle.click();
  const rows = group.locator('.tool-activity');
  await expect(rows.locator('summary .tool')).toHaveText(['system_overview · completed', 'top_processes · failed']);
  if (isMobile) {
    for (const heading of await group.locator('.activity-heading').all()) {
      expect((await heading.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  }
  await rows.nth(1).locator(':scope > summary').click();
  await expect(rows.nth(1).locator(':scope > pre')).toHaveText('Process lookup timed out');
  await expect(rows.nth(1).locator(':scope > pre')).toBeVisible();
});

function toolLines(first: number, last: number) {
  return Array.from({length:last - first + 1}, (_, index) => `line ${first + index}\n`).join('');
}

const scrollTop = (box: Locator) => box.evaluate(element => element.scrollTop);
const fromEnd = (box: Locator) => box.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight);

function scrollBox(box: Locator, offset: number | 'end') {
  return box.evaluate((element, offset) => new Promise<number>(resolve => {
    const before = element.scrollTop;
    element.scrollTop = offset === 'end' ? element.scrollHeight : before + offset;
    // Wait for the app to handle the scroll before publishing another snapshot.
    if (element.scrollTop === before) resolve(before);
    else element.addEventListener('scroll', () => resolve(element.scrollTop), {once:true});
  }), offset);
}

test('wraps long tool output and replaces progress updates in place', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Clone activity']);
  snapshot.status = 'running';
  snapshot.runId = '2';
  // A lone carriage return starts the next progress update. Before a line feed it is part of a Windows line ending.
  snapshot.liveTools = [{name:'git_clone', status:'running',
    output:"Cloning into '/workspace'...\r\nReceiving objects:   0% (1/9)\rReceiving objects:  50% (5/9)\r"}];
  snapshot.messages = [{id:'1', role:'user', text:'Clone the repository.'}, {
    id:'2', role:'assistant', text:'', calls:[{id:'clone', name:'git_clone', arguments:'{}'}]
  }];
  await openSnapshot(page, harness, snapshot);
  const running = page.locator('.tool-activity').filter({hasText:'git_clone · running'});
  await running.locator('summary').click();
  const output = running.locator('pre');
  await expect.poll(() => output.textContent()).toBe("Cloning into '/workspace'...\nReceiving objects:  50% (5/9)");

  const long = 'x'.repeat(600);
  snapshot.liveTools[0].output += 'Receiving objects: 100% (9/9), done.\n' + long + '\n';
  await expect.poll(() => output.textContent()).toBe("Cloning into '/workspace'...\nReceiving objects: 100% (9/9), done.\n" + long + '\n');
  expect(await output.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
});

test('caps long Bash output, pauses following on scroll-up and preserves the output after a stop', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Long activity']);
  snapshot.status = 'running';
  snapshot.runId = '2';
  const tool = {name:'bash', status:'running', output:toolLines(1, 200)};
  snapshot.liveTools = [tool];
  snapshot.messages = [{id:'1', role:'user', text:'Run the tests.'}, {
    id:'2', role:'assistant', text:'', calls:[{id:'bash', name:'bash', arguments:'{}'}]
  }];
  await openSnapshot(page, harness, snapshot);

  const activity = page.locator('.tool-activity').filter({hasText:'bash · running'});
  const running = activity.locator('pre');
  await expect(running).toBeVisible();
  await expect(running).toContainText('line 200');
  await expect(running).toHaveAttribute('tabindex', '0');
  await expect(running).toHaveCSS('overflow-y', /^(auto|scroll)$/);
  expect(await running.evaluate(element => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    return element.getBoundingClientRect().height - Math.min(24 * rem, innerHeight / 2);
  })).toBeLessThanOrEqual(1);
  await expect.poll(() => fromEnd(running)).toBeLessThan(2);
  tool.output += toolLines(201, 250);
  await expect(running).toContainText('line 250');
  await expect.poll(() => fromEnd(running)).toBeLessThan(2);

  const paused = await scrollBox(running, -10);
  expect(Math.abs(await fromEnd(running) - 10)).toBeLessThan(2);
  await running.evaluate(box => {
    const text = box.firstChild!;
    const start = text.textContent!.indexOf('line 249');
    getSelection()!.setBaseAndExtent(text, start, text, start + 'line 249'.length);
  });
  tool.output += toolLines(251, 300);
  await expect(running).toContainText('line 300');
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('line 249');
  expect(await scrollTop(running)).toBe(paused);
  await scrollBox(running, 'end');
  tool.output += toolLines(301, 350);
  await expect(running).toContainText('line 350');
  await expect.poll(() => fromEnd(running)).toBeLessThan(2);

  snapshot.status = 'stopped';
  snapshot.runId = undefined;
  snapshot.messages.push({id:'3', role:'tool', name:'bash', failed:true, text:tool.output});
  snapshot.liveTools = [];
  const stopped = page.locator('.tool-activity').filter({hasText:'bash · failed'}).locator('pre');
  await expect(stopped).toBeVisible();
  await expect(stopped).toHaveText(tool.output);
  expect(await scrollTop(stopped)).toBeGreaterThan(0);
  await expect.poll(() => fromEnd(stopped)).toBeLessThan(2);
  await expect(activity).toHaveCount(0);
});

test('opens long call arguments and successful results at the start and failed results at the end', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Saved tool activity']);
  const text = toolLines(1, 100);
  snapshot.status = 'failed';
  snapshot.messages = [
    {id:'1', role:'user', text:'Run the checks.'},
    {id:'2', role:'assistant', text:'', calls:[
      {id:'read', name:'read', arguments:text},
      {id:'check', name:'bash', arguments:'{}'}
    ]},
    {id:'3', role:'tool', name:'read', text},
    {id:'4', role:'tool', name:'bash', failed:true, text}
  ];
  await openSnapshot(page, harness, snapshot);

  await page.locator('.tool-group > summary').click();
  for (const status of ['call', 'result']) {
    const activity = page.locator('.tool-activity').filter({hasText:`read · ${status}`});
    await activity.evaluate(details => new Promise<void>(resolve => {
      details.addEventListener('toggle', () => requestAnimationFrame(() => resolve()), {once:true});
      details.querySelector('summary')!.click();
    }));
    const output = activity.locator('pre');
    await expect(output).toBeVisible();
    expect(await fromEnd(output)).toBeGreaterThan(0);
    expect(await scrollTop(output), status).toBe(0);
  }
  const failed = page.locator('.tool-activity').filter({hasText:'bash · failed'}).locator('pre');
  await expect(failed).toBeVisible();
  expect(await scrollTop(failed)).toBeGreaterThan(0);
  await expect.poll(() => fromEnd(failed)).toBeLessThan(2);
});

test('holds trimmed output and progress rewrites until the reader returns to the end', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Rewritten activity']);
  const initial = toolLines(1, 150);
  const retained = toolLines(51, 200);
  const appended = toolLines(201, 205);
  const tool = {name:'bash', status:'running', output:initial};
  snapshot.status = 'running';
  snapshot.runId = '101';
  snapshot.liveTools = [tool];
  snapshot.messages = [{id:'1', role:'user', text:'Run a long command.'}];
  await openSnapshot(page, harness, snapshot);
  const running = page.locator('.tool-activity').filter({hasText:'bash · running'}).locator('pre');
  await expect(running).toContainText('line 150');
  await expect.poll(() => fromEnd(running)).toBeLessThan(2);

  let paused = await scrollBox(running, -100);
  tool.output = retained + 'Progress: 10%\r';
  snapshot.partial = 'Received trimmed output.';
  await expect(page.getByText(snapshot.partial, {exact:true})).toBeVisible();
  expect(await running.textContent()).toBe(initial);
  expect(await scrollTop(running)).toBe(paused);

  await scrollBox(running, 'end');
  await expect.poll(() => running.textContent()).toBe(retained + 'Progress: 10%');
  await expect.poll(() => fromEnd(running)).toBeLessThan(2);
  paused = await scrollBox(running, -100);
  tool.output += 'Progress: 20%\r\n' + appended;
  snapshot.partial = 'Received a progress update.';
  await expect(page.getByText(snapshot.partial, {exact:true})).toBeVisible();
  expect(await running.textContent()).toBe(retained + 'Progress: 10%');
  expect(await scrollTop(running)).toBe(paused);

  await scrollBox(running, 'end');
  await expect.poll(() => running.textContent()).toBe(retained + 'Progress: 20%\n' + appended);
  await expect.poll(() => fromEnd(running)).toBeLessThan(2);
});

for (const location of ['chat', 'delegated transcript']) {
  test(`shows only the replacement Bash call's output in the ${location}`, async ({page,harness}) => {
    const [parent] = await seedChats(page.request, harness, ['Repeated Bash command']);
    const command = JSON.stringify({command:'./run-checks.sh'});
    const prefix = 'Starting checks.\n';
    const first = {name:'bash', callId:'reused', status:'running', output:prefix + toolLines(1, 150) + 'First call only.\n'};
    const replacement = {name:'bash', callId:'reused', status:'running', output:prefix + toolLines(151, 300) + 'Second call only.\n'};
    parent.status = 'running';
    const delegation = {conversationId:'98765', assignmentId:'97', title:'Review the patch', status:'running' as const};
    const snapshot = location === 'chat' ? parent : {...parent, id:delegation.conversationId};
    snapshot.runId = '101';
    snapshot.liveTools = [first];
    snapshot.messages = [{id:'100', role:'user', text:'Run the checks twice.'}, {
      id:'101', role:'assistant', text:'', calls:[{id:'reused', name:'bash', arguments:command}]
    }];
    await streamSnapshot(page, snapshot);
    if (snapshot !== parent) {
      parent.runId = '90';
      parent.liveTools = [];
      parent.delegations = [delegation];
      await streamSnapshot(page, parent);
      await page.route('**/conversations/' + snapshot.id, route => route.fulfill({json:snapshot}));
    }
    await page.goto(harness.url + '/chats/' + parent.id);
    if (snapshot !== parent) await page.getByRole('button', {name:/Review the patch transcript/}).click();

    const running = page.locator('.tool-activity').filter({hasText:'bash · running'}).locator(':scope > pre');
    await expect(running).toContainText('First call only.');
    await expect.poll(() => fromEnd(running)).toBeLessThan(2);
    await scrollBox(running, -100);
    expect(await fromEnd(running)).toBeGreaterThan(50);
    const specialist = snapshot !== parent
      ? await page.getByRole('region', {name:'Review the patch transcript'}).elementHandle()
      : undefined;

    snapshot.messages.push({id:'107', role:'tool', name:'bash', callId:'reused', text:'First call only.'},
      {id:'108', role:'assistant', text:'', calls:[{id:'reused', name:'bash', arguments:command}]});
    snapshot.runId = '108';
    snapshot.liveTools = [replacement];
    snapshot.partial = 'Received the second call.';
    await expect(page.getByText(snapshot.partial, {exact:true})).toBeVisible();
    await page.locator('.tool-group > summary').click();
    if (specialist) expect(await specialist.evaluate(element => element.isConnected)).toBe(true);
    await expect(running).toHaveText(replacement.output);
    await expect.poll(() => fromEnd(running)).toBeLessThan(2);

    replacement.output += toolLines(301, 350);
    await expect(running).toHaveText(replacement.output);
    await expect.poll(() => fromEnd(running)).toBeLessThan(2);
  });
}

test('keeps the transcript in place after a small upward scroll while a tool streams', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Streaming transcript']);
  const tool = {name:'bash', status:'running', output:toolLines(1, 2)};
  snapshot.status = 'running';
  snapshot.liveTools = [tool];
  snapshot.messages = Array.from({length:24}, (_, index) => ({
    id:String(index + 1), role:index % 2 ? 'assistant' : 'user', text:`Message ${index + 1}`
  }));
  await openSnapshot(page, harness, snapshot);
  const transcript = page.locator('.transcript');
  const running = page.locator('.tool-activity').filter({hasText:'bash · running'}).locator('pre');
  const latest = page.getByRole('button', {name:'Latest message'});
  await expect(running).toContainText('line 2');
  await scrollBox(transcript, 'end');

  const paused = await scrollBox(transcript, -30);
  await expect(latest).toBeVisible();
  tool.output += toolLines(3, 7);
  await expect(running).toContainText('line 7');
  expect(await scrollTop(transcript)).toBe(paused);

  await scrollBox(transcript, 'end');
  await expect(latest).toBeHidden();
  const resumed = await scrollTop(transcript);
  expect(resumed).toBeGreaterThan(paused + 30);
  tool.output += toolLines(8, 13);
  await expect(running).toContainText('line 13');
  await expect.poll(() => scrollTop(transcript)).toBeGreaterThan(resumed + 30);
});

test('preserves selection and code controls when the running reply is saved', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Promote reply']);
  const text = `~~~js\nfirst('${'x'.repeat(200)}')\n~~~\n\n~~~js\nsecond()\n~~~`;
  snapshot.status = 'running';
  snapshot.runId = '101';
  snapshot.messages = [{id:'1.0', role:'assistant', text}];
  snapshot.partial = text + '\n\nDone';
  await openSnapshot(page, harness, snapshot);
  const live = page.locator('.thread > article:not([data-message-id]) .markdown');
  await expect(live.locator('p')).toHaveText('Done');
  const original = await live.evaluateHandle(root => {
    const [, wrap] = root.querySelectorAll<HTMLButtonElement>('[aria-label="Wrap long lines"]');
    wrap.click();
    wrap.focus({preventScroll:true});
    const pre = root.querySelector('pre')!;
    pre.scrollLeft = 80;
    const code = pre.querySelector('code')!.firstChild!;
    getSelection()!.setBaseAndExtent(code, 0, code, 5);
    return {root, wrap, code};
  });

  snapshot.status = 'idle';
  snapshot.runId = undefined;
  snapshot.messages.push({id:'2.0', role:'assistant', text:snapshot.partial + '.'});
  snapshot.partial = '';
  const saved = page.locator('[data-message-id="2.0"]');
  await expect(saved.locator('p')).toHaveText('Done.');
  await expect(saved.getByRole('button', {name:'Copy Markdown'})).toHaveCount(1);
  expect(await saved.evaluate((article, {root, wrap, code}) => ({
    retained:article.querySelector('.markdown') === root,
    focused:document.activeElement === wrap,
    selected:getSelection()?.anchorNode === code && getSelection()?.toString() === 'first',
    scrollLeft:article.querySelector('pre')!.scrollLeft,
    wrapping:Array.from(article.querySelectorAll('[aria-pressed]'), b => b.getAttribute('aria-pressed'))
  }), original)).toEqual({retained:true, focused:true, selected:true, scrollLeft:80, wrapping:['false','true']});
});

test('shows live search actions and restores the saved steps and sources on reload', async ({page,harness,isMobile}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Search activity']);
  snapshot.status = 'running';
  snapshot.messages = [{id:'1', role:'user', text:'Find the Pi docs.'}];
  await streamSnapshot(page, snapshot);
  await page.goto(harness.url);
  await expect(page.getByText('Waiting for response…')).toBeVisible();

  const searches: NonNullable<ConversationSnapshot['liveSearches']> = [
    {id:'s1', status:'running', action:'search', query:'pi-durable documentation'}
  ];
  snapshot.liveSearches = searches;
  snapshot.liveTools = [{name:'read_file', status:'running', output:''}];
  const activity = page.locator('.search-activity');
  await expect(activity.locator('.preview').filter({hasText:'pi-durable documentation'})).toBeVisible();
  await expect(activity.getByText('running', {exact:true})).toBeVisible();
  if (isMobile) expect((await activity.locator('.call-heading').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(page.getByText('read_file · running', {exact:true})).toBeVisible();
  searches[0].queries = ['pi-durable documentation', 'pi-durable examples'];
  searches[0].status = 'completed';
  searches.push({id:'s2', status:'failed', action:'open_page', url:'https://example.org/pi'});
  await expect(activity.locator(':scope > summary')).toContainText('2 calls');
  await expect(activity.getByText('failed', {exact:true})).toBeVisible();
  await expect(page.getByText('Waiting for response…')).toBeHidden();

  snapshot.status = 'idle';
  snapshot.liveSearches = [];
  snapshot.liveTools = [];
  snapshot.messages.push({
    id:'2', role:'assistant', text:'Here are the docs.', searches,
    calls: [{id:'local', name:'read_file', arguments:'{}'}],
    sources:[
      {url:'https://example.org/docs', title:'Pi docs'}, {url:'javascript:void(0)', title:'Invalid source'},
      {url:'https://name@example.org/', title:'Credentialed source'}, {url:'https://example.org/docs#usage'}
    ]
  });
  await expect(page.getByText('Here are the docs.')).toBeVisible();
  await page.reload();
  await expect(activity).toHaveCount(1);
  await activity.locator(':scope > summary').click();
  await expect(activity.locator('li')).toHaveCount(2);
  await expect(page.getByText('read_file · call', {exact:true})).toBeVisible();
  await expect(activity.locator('.preview').filter({hasText:'pi-durable documentation'})).toBeVisible();
  await expect(activity.getByText('example.org/pi', {exact:true})).toBeVisible();
  await activity.getByText('example.org/pi', {exact:true}).click();
  await expect(activity.getByText('https://example.org/pi', {exact:true})).toBeVisible();
  await activity.getByText('+1 query').click();
  await expect(activity.getByText('pi-durable examples', {exact:true})).toBeVisible();
  await expect(page.getByRole('link', {name:'Pi docs'})).toHaveAttribute('href', 'https://example.org/docs');
  await expect(page.getByText('Invalid source')).toHaveCount(0);
  await expect(page.getByText('Credentialed source')).toHaveCount(0);
  const copied = await captureClipboard(page);
  await page.getByRole('button', {name:'Copy Markdown'}).click();
  await expect.poll(copied).toBe('Here are the docs.');
  await page.getByRole('button', {name:'Copy source links'}).click();
  await expect.poll(copied).toBe('https://example.org/docs\nhttps://example.org/docs#usage');
});

test('offers source links and a permalink when a saved reply has only citations', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Saved sources']);
  snapshot.messages = [{id:'1.0', role:'assistant', timestamp:10, text:'', sources:[{url:'https://example.org/report'}]}];
  await openSnapshot(page, harness, snapshot);
  const saved = page.locator('[data-message-id="1.0"]');
  await expect(saved.getByRole('button', {name:'Copy Markdown'})).toHaveCount(0);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('Denied'); }; });
  const links = saved.getByRole('button', {name:'Copy source links'});
  await links.click();
  await expect(saved.getByRole('status')).toHaveText('Copy unavailable');
  const copied = await captureClipboard(page);
  await links.click();
  await expect.poll(copied).toBe('https://example.org/report');
  await expect(saved.getByRole('status')).toHaveText('Links copied');
  await saved.getByRole('button', {name:/^Replied /}).click();
  await expect(saved.getByRole('button', {name:'Copy message link'})).toBeVisible();
});

test('keeps the reading position when scrolling during a history request', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Paged chat']);
  const messages = (start: number) => Array.from({length:24}, (_, i) =>
    ({ id:String(start + i), role:'user' as const, text:'Message ' + (start + i) }));
  snapshot.before = 25;
  snapshot.messages = messages(25);
  const release = Promise.withResolvers<void>();
  await page.route('**/history?before=25', async route => {
    await release.promise;
    await route.fulfill({json:{messages:messages(1)}});
  });
  await openSnapshot(page, harness, snapshot);
  const reading = page.getByText('Message 28', {exact:true});
  const top = () => reading.evaluate(el => el.getBoundingClientRect().top);
  const request = page.waitForRequest('**/history?before=25');
  await page.getByRole('button', {name:'Load earlier messages'}).click();
  await request;
  await page.locator('.transcript').evaluate(el => { el.scrollTop = 150; });
  await expect(reading).toBeInViewport();
  const before = await top();
  release.resolve();
  await expect(page.locator('article.user')).toHaveCount(48);
  expect(Math.abs(await top() - before)).toBeLessThan(2);
});

test('preserves the full transcript when streaming advances during history loading', async ({page,harness,isMobile}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Paged chat']);
  const message = (id: number) => ({ id:String(id), role:'user' as const, text:'Message ' + id });
  const clone = {id:'clone', name:'git_clone', arguments:JSON.stringify({url:'https://github.com/discourse/discourse', directory:'discourse'})};
  snapshot.before = 2;
  snapshot.messages = [{id:'2.0', role:'tool', name:clone.name, callId:clone.id, text:'Cloned into /workspace/discourse'}, message(2), message(3)];
  await streamSnapshot(page, snapshot);
  const release = Promise.withResolvers<void>();
  await page.route('**/history?before=2', async route => {
    await release.promise;
    await route.fulfill({json:{messages:[message(1), {id:'1.1', role:'assistant', text:'', calls:[clone]}]}});
  });
  await page.goto(harness.url + '/chats/' + snapshot.id);
  const milestone = page.locator('.tool-activity > summary');
  await expect(milestone).toContainText('Cloned into /workspace/discourse');
  await expect(milestone).toContainText('git_clone · result');
  const requested = page.waitForRequest(request => request.url().endsWith('/history?before=2'));
  await page.getByRole('button', {name:'Load earlier messages'}).click();
  await requested;
  try {
    snapshot.before = 3;
    snapshot.messages = [message(3), message(4)];
    await expect(page.getByText('Message 4', {exact:true})).toBeVisible();
  } finally {
    release.resolve();
  }
  const transcript = page.locator('article.user');
  await expect(transcript).toHaveText([/Message 1/, /Message 2/, /Message 3/, /Message 4/]);
  await expect(milestone).toContainText('Clone discourse');
  await expect(milestone).toContainText('Cloned into /workspace/discourse');
  await expect(milestone).toContainText('git_clone · completed');
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  await page.getByRole('link', {name:'Paged chat'}).click();
  await expect(transcript).toHaveText([/Message 1/, /Message 2/, /Message 3/, /Message 4/]);

  // A reconnect can return an entry that was previously retained in history.
  snapshot.before = undefined;
  snapshot.messages = [1, 2, 3, 4, 5].map(message);
  await expect(page.getByText('Message 5', {exact:true})).toBeVisible();
  snapshot.before = 4;
  snapshot.messages = [4, 5, 6].map(message);
  await expect(transcript).toHaveText([/Message 1/, /Message 2/, /Message 3/, /Message 4/, /Message 5/, /Message 6/]);

  // After a long disconnect the next page must start at the fresh window's cursor.
  snapshot.before = 20;
  snapshot.messages = [21, 22].map(message);
  await expect(transcript).toHaveText([/Message 21/, /Message 22/]);
  await expect(page.getByRole('button',{name:'Load earlier messages'})).toBeVisible();
});

test('opens message links across history pages and follows same-chat navigation', async ({page,harness,message:composer}) => {
  const [chat] = await seedChats(page.request, harness, ['Linked chat']);
  const url = harness.url + '/chats/' + chat.id;
  const message = (id: number) => ({ id:id + '.0', role:'user' as const, text:'Message ' + id });
  chat.before = 12;
  chat.messages = Array.from({length:20}, (_, i) => message(13 + i));
  await streamSnapshot(page, chat);
  const requests: number[] = [];
  const release = Promise.withResolvers<void>();
  await page.route('**/history?before=*', async route => {
    const params = new URL(route.request().url()).searchParams;
    const target = Number(params.get('around'));
    requests.push(target);
    if (target === 8) await release.promise;
    const messages = target === 11 ? [message(11), message(12)] : [message(target)];
    return route.fulfill({json:{messages, before:target - 1, next:null}});
  });
  // Earlier pages can load while the Markdown chunk is still in flight.
  const formatting = Promise.withResolvers<void>();
  await page.route(/\/assets\/Markdown-[\w-]+\.js$/, async route => {
    await formatting.promise;
    await route.continue();
  });
  try {
    await page.goto(url + '?view=recent#message-11.0');
    await expect.poll(() => requests).toEqual([11]);
  } finally { formatting.resolve(); }
  const earlier = page.locator('article[data-message-id="11.0"]');
  const latest = page.locator('article[data-message-id="32.0"]');
  await expect(earlier).toBeFocused();
  await expect(earlier).toBeInViewport();
  await expect(page).toHaveURL(url + '#message-11.0');
  await page.goto(url + '#message-32.0');
  await expect(latest).toBeFocused();
  await expect(latest).toBeInViewport();
  await pasteImage(composer);
  await page.getByRole('button', {name:'Preview clipboard.png'}).click();
  await expect(page.getByRole('button', {name:'Close preview'})).toBeFocused();
  await page.goBack();
  await expect(earlier).toBeFocused();
  await expect(earlier).toBeInViewport();
  await page.getByRole('button', {name:'Remove clipboard.png'}).click();
  await page.goto(url + '#message-99.0');
  await expect(page.getByText(/Could not show that message/)).toBeVisible();
  await expect(page.getByRole('heading', { name: chat.title })).toBeFocused();
  expect(requests).toEqual([11]);

  // A newer link can finish while the superseded request is still stalled.
  const pending = page.waitForRequest('**/history?before=10&around=8');
  await page.goto(url + '#message-8.0');
  await pending;
  try {
    await page.goto(url + '#message-10.0');
    await expect(page.locator('article[data-message-id="10.0"]')).toBeFocused();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(requests).toEqual([11, 8, 10]);
  } finally { release.resolve(); }

  // Same-chat navigation can also arrive while an unrelated send is pending.
  const reply = Promise.withResolvers<void>();
  await page.route('**/conversations/*/messages', async route => {
    await reply.promise;
    await route.fulfill({status:429, json:{error:'Try later.'}});
  });
  const linked = page.locator('article[data-message-id="9.0"]');
  try {
    const sending = page.waitForRequest('**/conversations/*/messages');
    await sendMessage(page, 'Follow-up');
    await sending;
    await page.goto(url + '#message-9.0');
    await expect(linked).toBeFocused();
    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally { reply.resolve(); }
  await expect(page.getByRole('alert')).toHaveText('Try later.');
  await expect(linked).toBeFocused();
});

test('opens a distant link in one page and fills the gap up to a wider live window', async ({ page, harness, message }) => {
  const [chat] = await seedChats(page.request, harness, ['Long transcript']);
  const rows = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) =>
    ({ id: (first + i) + '.0', role: 'user' as const, text: 'Message ' + (first + i) }));
  const row = (id: number) => page.locator('article[data-message-id="' + id + '.0"]');
  chat.before = 110;
  chat.messages = rows(111, 124);
  await streamSnapshot(page, chat);
  const requests: string[] = [];
  const release = Promise.withResolvers<void>();
  let retry = false;
  await page.route('**/history?before=*', async route => {
    const query = new URL(route.request().url()).search;
    requests.push(query);
    if (query === '?before=110&around=50') {
      await release.promise;
      return route.fulfill({ json: { messages: rows(39, 62), before: 38, next: 63 } });
    }
    if (query === '?before=100&around=63') return route.fulfill({ json: { messages: rows(52, 75), before: 51, next: 76 } });
    if (query === '?before=38') return route.fulfill({ json: { messages: rows(15, 38), before: 14 } });
    if (query === '?before=100&from=76' && !retry) {
      retry = true;
      return route.fulfill({ status: 503, json: { error: 'History unavailable' } });
    }
    if (query === '?before=100&from=76') return route.fulfill({ json: { messages: rows(76, 86), next: 87 } });
    if (query === '?before=90&from=87') return route.fulfill({ json: { messages: rows(87, 90), next: null } });
    return route.abort();
  });

  const url = harness.url + '/chats/' + chat.id;
  await page.goto(url + '#message-50.0');
  try {
    await expect.poll(() => requests).toEqual(['?before=110&around=50']);
    chat.before = 100;
    chat.messages = rows(101, 124);
    await expect(row(101)).toBeAttached();
  } finally { release.resolve(); }
  await expect(row(50)).toBeFocused();
  await expect(row(50)).toBeInViewport();
  expect(requests).toHaveLength(1);
  await expect(page.locator('.transcript article')).toHaveCount(48);
  const gap = page.getByRole('button', { name: 'Load messages in between' });
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await expect(row(15)).toBeAttached();
  // An overlapping link keeps the manually loaded page and the earlier excerpt.
  await message.fill('Keep editing');
  await page.evaluate(() => location.hash = '#message-63.0');
  await expect(row(63)).toBeInViewport();
  await expect(message).toBeFocused();
  await expect(row(15)).toBeAttached();

  await gap.click();
  await expect(page.locator('.history-gap [role=alert]')).toHaveText('History unavailable');
  await gap.focus();
  await page.keyboard.press('Enter');
  await expect(row(76)).toBeFocused();
  await expect(row(76)).toBeInViewport();
  await expect(page.getByText('History unavailable')).toHaveCount(0);

  // Reconnection can supply part of the missing interval. Never request it twice.
  chat.before = 90;
  chat.messages = rows(91, 124);
  await expect(row(91)).toBeAttached();
  await gap.click();
  await expect(gap).toHaveCount(0);
  const ids = await page.locator('.transcript article').evaluateAll(nodes => nodes.map(node => node.dataset.messageId));
  expect(ids).toEqual(rows(15, 124).map(message => message.id));
});

test('keeps pending links and earlier pages when a reconnect joins the ranges', async ({ page, harness }) => {
  const [chat] = await seedChats(page.request, harness, ['Reconnecting']);
  const rows = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) =>
    ({ id: (first + i) + '.0', role: 'user' as const, text: 'Entry ' + (first + i) }));
  chat.before = 20;
  chat.messages = rows(21, 26);
  await streamSnapshot(page, chat);
  await page.route('**/history?before=20&around=10', route =>
    route.fulfill({ json: { messages: rows(9, 13), before: 8, next: 14 } }));
  const url = harness.url + '/chats/' + chat.id;
  await page.goto(url + '#message-10.0');
  await expect(page.locator('[data-message-id="10.0"]')).toBeFocused();

  async function widenDuring(query: string, first: number, action: () => Promise<unknown>, reply: object) {
    const release = Promise.withResolvers<void>();
    const path = '**/history?' + query;
    await page.route(path, async route => {
      await release.promise;
      await route.fulfill({ json: reply });
    });
    try {
      await Promise.all([page.waitForRequest(path), action()]);
      chat.before = first - 1;
      chat.messages = rows(first, 26);
      await expect(page.locator('[data-message-id="' + first + '.0"]')).toBeAttached();
    } finally { release.resolve(); }
  }
  await widenDuring('before=8&around=6', 14, () => page.goto(url + '#message-6.0'),
    { messages: rows(5, 8), before: 4, next: null });
  await expect(page.locator('[data-message-id="6.0"]')).toBeFocused();
  await widenDuring('before=4', 3, () => page.getByRole('button', { name: 'Load earlier messages' }).click(),
    { messages: rows(1, 4) });
  await expect(page.locator('.transcript article')).toHaveCount(26);
  const ids = await page.locator('.transcript article').evaluateAll(nodes => nodes.map(node => node.dataset.messageId));
  expect(ids).toEqual(rows(1, 26).map(message => message.id));
});

test('keeps wide tables inside the reply and copies commented commands verbatim', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Review a script']);
  const command = [
    'echo "a # in quotes" \\# https://example.org/#docs  # <img src=x>',
    "echo 'another # string'  # last comment", ''
  ].join('\n');
  snapshot.messages = [{id:'1', role:'assistant', text:[
    '| Package | Checksum |', '| --- | --- |', '| web | ' + 'b94d27b9'.repeat(32) + ' |', '',
    '```sh', command + '```', '', '```yml', 'value: "#abc"  # color', '```'
  ].join('\n')}];
  await openSnapshot(page, harness, snapshot);
  const reply = page.locator('.markdown');
  const scroller = reply.locator('.table-scroll');
  await expect(scroller.getByRole('columnheader')).toHaveText(['Package', 'Checksum']);
  expect(await scroller.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await page.locator('.transcript').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(reply.locator('.code-comment')).toHaveText(['# <img src=x>', '# last comment', '# color']);
  await expect(reply.locator('img')).toHaveCount(0);
  const copied = await captureClipboard(page);
  const wrap = reply.getByRole('button', {name:'Wrap long lines'}).first();
  await wrap.click();
  await expect(wrap).toHaveAttribute('aria-pressed', 'true');
  await expect(reply.locator('pre').first()).toHaveCSS('white-space', 'pre-wrap');
  await reply.getByRole('button', {name:'Copy code'}).first().click();
  await expect.poll(copied).toBe(command);
});

test('highlights fenced diffs and copies the original patch', async ({page,harness,isMobile}) => {
  await openWorkspace(page, harness);
  const patch = [
    'diff --git a/notes.txt b/notes.txt', 'index 47aef98..5612320 100644',
    '--- a/notes.txt', '+++ b/notes.txt', '@@ -1,2 +1,3 @@', ' unchanged',
    '--- remove this', '+++ add this', '+\t<div>literal markup</div>',
    'diff --git a/other.txt b/other.txt', '--- a/other.txt', '+++ b/other.txt',
    '@@ -1 +1 @@', '-before', '+after', ''
  ].join('\n');
  await sendMessage(page, 'A patch\n\n```diff\n' + patch + '```\n\n```txt\n+plain text\n```');

  const blocks = page.locator('.markdown pre > code');
  await expect(blocks).toHaveCount(2);
  const diff = blocks.first();
  await expect(diff.locator('.diff-hunk')).toHaveText(['@@ -1,2 +1,3 @@', '@@ -1 +1 @@']);
  await expect(diff.locator('.diff-removed')).toHaveText(['--- remove this', '-before']);
  await expect(diff.locator('.diff-added')).toHaveText(['+++ add this', '+ <div>literal markup</div>', '+after']);
  await expect(blocks.last().locator('span')).toHaveCount(0);

  const copied = await captureClipboard(page);
  const copy = page.getByRole('button', {name:'Copy code', exact:true}).first();
  if (isMobile) {
    for (const control of [copy, page.getByRole('button', {name:'Wrap long lines'}).first()]) {
      const box = (await control.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    }
  }
  await copy.click();
  await expect.poll(copied).toBe(patch);
});

test('shows the sent time and copies the original user and assistant text after reload', async ({page,harness}) => {
  await openWorkspace(page, harness);
  const text = 'Compare these two\n\nKeep the **original** formatting.';
  await sendMessage(page, text);

  const user = page.locator('article.user');
  const time = user.locator('time');
  await expect(time).toBeVisible();
  const saved = await time.getAttribute('datetime');
  expect(saved).toBeTruthy();
  const sentAt = Date.parse(saved!);
  expect(Math.abs(Date.now() - sentAt)).toBeLessThan(60_000);
  const exactTime = await page.evaluate(value =>
    new Intl.DateTimeFormat(undefined, {dateStyle:'full', timeStyle:'long'}).format(value), sentAt);
  await expect(time).toHaveAttribute('title', exactTime);

  await page.clock.setFixedTime(new Date(sentAt + 38 * 60_000));
  await page.reload();
  await expect(time).toHaveText('38m');
  await expect(time).toHaveAttribute('datetime', saved!);
  await expect(time).toHaveAttribute('title', exactTime);

  const copied = await captureClipboard(page);
  await user.getByRole('button', {name:'Sent ' + exactTime, exact:true}).click();
  await expect(user.locator(':popover-open')).toContainText(exactTime);
  await user.getByRole('button', {name:'Copy message link'}).click();
  await expect.poll(copied).toBe(page.url() + '#' + await user.getAttribute('id'));
  await expect(user.locator(':popover-open')).toContainText('Link copied');
  await page.keyboard.press('Escape');
  await expect(user.locator(':popover-open')).toHaveCount(0);

  await user.getByRole('button', {name:'Copy message'}).click();
  await expect(user.getByRole('status')).toHaveText('Copied');
  expect(copied()).toBe(text);
  await page.locator('article').filter({has:page.locator('.markdown')}).getByRole('button', {name:'Copy Markdown'}).click();
  await expect.poll(copied).toBe('Local echo: ' + text);
});

test('sidebar width responds to drag and keyboard, persists, and keeps the mobile drawer layout', async ({page,harness,isMobile}) => {
  await openWorkspace(page, harness);
  const separator = page.getByRole('separator', {name:'Sidebar width'});
  if (isMobile) {
    await page.getByRole('button', {name:'Open navigation'}).click();
    await expect(page.getByRole('dialog', {name:'Workspace navigation'})).toBeVisible();
    await expect(separator).toBeHidden();
    return;
  }

  const sidebar = page.getByRole('complementary', {name:'Workspace navigation'});
  await expect(separator).toBeVisible();
  const width = () => sidebar.evaluate(el => el.getBoundingClientRect().width);
  const initial = await width();
  const box = (await separator.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 75, y, {steps:5});
  await page.mouse.up();
  await expect.poll(width).toBeGreaterThan(initial + 50);
  const dragged = await width();
  await separator.focus();
  await separator.press('ArrowLeft');
  const adjusted = dragged - 16;
  await expect.poll(width).toBe(adjusted);
  await page.reload();
  await expect(separator).toBeVisible();
  await expect.poll(width).toBe(adjusted);
  await separator.press('Home');
  await expect.poll(width).toBe(220);
  await separator.press('End');
  const viewport = page.viewportSize()!;
  const widest = Math.min(560, Math.floor(viewport.width * .45));
  await expect.poll(width).toBe(widest);
  await page.setViewportSize({width:800,height:viewport.height});
  await expect.poll(width).toBe(Math.min(widest, 360));
  await page.setViewportSize(viewport);
  await expect.poll(width).toBe(widest);
  await separator.dblclick();
  await expect.poll(width).toBe(initial);
});

test('sidebar groups recent chats by local day and timestamps only duplicate titles', async ({page,harness,isMobile}) => {
  const chats = await seedChats(page.request, harness, ['Check logs', 'Release plan', 'Check logs']);
  const dates = [new Date(2025, 5, 20, 11), new Date(2025, 5, 20, 9), new Date(2025, 5, 19, 18)];
  await page.clock.setFixedTime(new Date(2025, 5, 20, 12));
  await page.route('**/api/v1/conversations', route => route.fulfill({
    json: chats.map((chat, index) => ({...chat, createdAt:dates[index].getTime()}))
  }));
  await page.goto(harness.url + '/chats/new');
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  const history = page.getByRole('navigation', {name:'Conversations'});
  const headings = history.getByRole('heading');
  await expect(headings).toHaveText(['Today', 'Earlier']);
  await expect(history.locator('.nav-title')).toHaveText(['Check logs', 'Release plan', 'Check logs']);
  const timestamps = history.locator('time');
  await expect(timestamps).toHaveCount(2);
  const shortDates = await page.evaluate(values => values.map(value =>
    new Intl.DateTimeFormat(undefined, {month:'short', day:'numeric'}).format(value)), [dates[0].getTime(), dates[2].getTime()]);
  await expect(timestamps).toHaveText(shortDates);
  await expect(timestamps.first()).toHaveAttribute('datetime', dates[0].toISOString());
  await expect(timestamps.last()).toHaveAttribute('datetime', dates[2].toISOString());
  await expect(history.getByRole('link', {name:'Release plan', exact:true}).locator('time')).toHaveCount(0);
});

test('loads older chats by keyboard and scroll and counts duplicate titles across batches', async ({page,harness,isMobile,message}) => {
  const [chat] = await seedChats(page.request, harness, ['Repeated']);
  const rows = Array.from({length:220}, (_, i) => ({
    ...chat, id:String(i + 1), title:i === 0 || i === 219 ? chat.title : 'Fixture ' + i, createdAt:chat.createdAt - i * 60_000
  }));
  await page.route('**/api/v1/conversations', route => route.fulfill({json:rows}));
  await page.goto(harness.url + '/chats/new');
  await expect(message).toBeVisible();
  const history = page.locator('#sidebar-conversations');
  const links = history.locator('a');
  if (isMobile) {
    await expect(links).toHaveCount(0);
    await page.getByRole('button', {name:'Open navigation'}).click();
  }
  await expect(links.first().locator('time')).toBeVisible();
  await expect(history.locator('time')).toHaveCount(1);
  const loaded = await links.count();
  await links.last().focus();
  await page.keyboard.press('Tab'); // Chat options
  await page.keyboard.press('Tab');
  await expect(links.nth(loaded)).toBeFocused();
  await history.evaluate(nav => { nav.scrollTop = nav.scrollHeight; });
  await expect(links).toHaveCount(rows.length);
  await expect(history.locator('time')).toHaveCount(2);

  await page.getByRole('button', {name:'Open quick switcher'}).click();
  const dialog = page.getByRole('dialog', {name:'Quick switcher'});
  const search = dialog.getByRole('combobox');
  await search.fill('fixture');
  const options = dialog.getByRole('option');
  const selected = dialog.getByRole('option', {selected:true}).locator('.label');
  await expect(selected).toHaveText('Fixture 1');
  expect(await options.count()).toBeLessThan(rows.length - 2);
  await search.press('ArrowUp');
  await expect(selected).toHaveText('Fixture 218');
  const lastBatch = await options.count();
  expect(lastBatch).toBeLessThan(rows.length - 2);
  await dialog.getByRole('listbox').evaluate(list => { list.scrollTop = 0; });
  await expect(options.nth(lastBatch)).toBeAttached();
  await search.press('ArrowDown');
  await expect(selected).toHaveText('Fixture 1');
  await search.fill('fixture 218');
  await expect(options).toHaveCount(1);
});

test('duplicate chats share one line with a compact time and expose their exact creation date', async ({page,harness,isMobile}) => {
  const title = 'Find a good hotel near the railway station for the weekend';
  const chats = await seedChats(page.request, harness, [title, title, title]);
  const dates = [new Date(2025, 5, 20, 10, 44, 30), new Date(2025, 5, 20, 9, 52, 26), new Date(2025, 5, 20, 9, 52, 1)];
  await page.route('**/api/v1/conversations', route => route.fulfill({
    json: chats.map((chat, index) => ({...chat, createdAt:dates[index].getTime()}))
  }));
  await page.goto(harness.url + '/chats/new');
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  const history = page.getByRole('navigation', {name:'Conversations'});
  const timestamps = history.locator('time');
  const expected = await page.evaluate(([first, second, third]) => {
    const brief = new Intl.DateTimeFormat(undefined, {timeStyle:'short'});
    const precise = new Intl.DateTimeFormat(undefined, {timeStyle:'medium'});
    return {
      times:[brief.format(first), precise.format(second), precise.format(third)],
      clocks:[first, second, third].map(time => precise.format(time)),
      full:new Intl.DateTimeFormat(undefined, {dateStyle:'medium', timeStyle:'medium'}).format(first)
    };
  }, dates.map(date => date.getTime()));
  await expect(timestamps).toHaveText(expected.times);
  await expect(timestamps.first()).toHaveAttribute('title', expected.full);
  const trigger = history.getByRole('button', {name:'Options for ' + title}).first();
  await trigger.locator('..').hover();
  const heading = (await history.locator('.nav-title').first().boundingBox())!;
  const time = (await timestamps.first().boundingBox())!;
  expect(time.y).toBeLessThan(heading.y + heading.height);
  expect(time.x).toBeGreaterThanOrEqual(heading.x + heading.width);
  expect(time.x + time.width).toBeLessThanOrEqual((await trigger.boundingBox())!.x);
  await trigger.click();
  await expect(history.getByRole('group', {name:'Chat options'})).toContainText(expected.full);
  await page.keyboard.press('Escape');

  await page.getByRole('button', {name:'Open quick switcher'}).click();
  const dialog = page.getByRole('dialog', {name:'Quick switcher'});
  const matches = dialog.getByRole('option', {name:title});
  await expect(matches).toContainText(expected.clocks);
  await dialog.getByRole('combobox').fill('hotel');
  await expect(matches).toContainText(expected.clocks);
});

test('double-clicking the open chat title renames the conversation', async ({page,harness}) => {
  const [chat] = await seedChats(page.request, harness, ['Planning notes']);
  await page.goto(harness.url + '/chats/' + chat.id);
  const header = page.locator('main > header');
  const heading = header.getByRole('heading', {name:chat.title, exact:true});
  const editor = header.getByRole('textbox', {name:'Conversation title'});
  await heading.dblclick();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(chat.title);
  await editor.fill('Discard this title');
  await editor.press('Escape');
  await expect(heading).toBeVisible();
  await heading.dblclick();
  await editor.fill('Updated planning notes');
  await editor.press('Enter');
  const updatedHeading = header.getByRole('heading', {name:'Updated planning notes', exact:true});
  await expect(updatedHeading).toBeVisible();
  await page.reload();
  await expect(updatedHeading).toBeVisible();
});

test('Tab leaves Chat options without covering the next chat or taking its focus', async ({page,harness,isMobile}) => {
  await seedChats(page.request, harness, ['First chat', 'Second chat']);
  await page.goto(harness.url + '/chats/new');
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  const history = page.getByRole('navigation', {name:'Conversations'});
  const trigger = history.getByRole('button', {name:/^Options for /}).first();
  const actions = history.getByRole('group', {name:'Chat options'});
  await trigger.press('Enter');
  await expect(actions.getByRole('button', {name:'Rename'})).toBeVisible();
  for (const name of ['Rename', 'Pin', 'Routines', 'Archive']) {
    await page.keyboard.press('Tab');
    await expect(actions.getByRole('button', {name})).toBeFocused();
  }
  await page.keyboard.press('Tab');
  await expect(history.getByRole('link').nth(1)).toBeFocused();
  await expect(actions).toBeHidden();
});

test('keeps pinned chats above recents without disturbing search, focus or the open draft', async ({ page, harness, isMobile, message }) => {
  const [first, second, active] = await seedChats(page.request, harness, ['Old notes', 'More notes', 'Latest notes']);
  await page.goto(harness.url + '/chats/' + active.id);
  await message.fill('Keep my draft');
  const nav = page.getByRole('navigation', { name: 'Conversations' });
  const links = nav.getByRole('link');
  const pins = nav.getByRole('heading', { name: 'Pinned' });
  const toggle = async (title: string, action: 'Pin' | 'Unpin') => {
    const options = nav.getByRole('button', { name: 'Options for ' + title });
    await options.press('Enter');
    await nav.getByRole('button', { name: action, exact: true }).press('Enter');
    await expect(options).toBeFocused();
  };
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(pins).toHaveCount(0);
  await toggle(first.title, 'Pin');
  await expect(pins).toBeVisible();
  await expect(links).toHaveText([first.title, active.title, second.title]);
  await toggle(second.title, 'Pin');
  await page.reload();
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(links).toHaveText([second.title, first.title, active.title]);
  // An inactive chat changed in another tab. Use its fresh search result.
  await expect(await page.request.patch(harness.url + '/api/v1/conversations/' + first.id, {
    headers: { Origin: harness.origin }, data: { pinned: false },
  })).toBeOK();
  const search = page.getByRole('searchbox', { name: 'Search chats' });
  await search.fill('notes');
  await expect(pins).toHaveCount(0);
  await expect(links).toHaveText([active.title, second.title, first.title]);
  await toggle(first.title, 'Pin');
  await toggle(first.title, 'Unpin');
  await search.clear();
  await expect(links).toHaveText([second.title, active.title, first.title]);
  await toggle(second.title, 'Unpin');
  await expect(pins).toHaveCount(0);
  await expect(links).toHaveText([active.title, second.title, first.title]);
  if (isMobile) await page.getByRole('button', { name: 'Close navigation' }).click();
  await expect(page).toHaveURL(harness.url + '/chats/' + active.id);
  await expect(message).toHaveValue('Keep my draft');
});

test('sidebar actions manage another chat without leaving the open conversation', async ({page,harness,isMobile,message}) => {
  const [selected, other] = await seedChats(page.request, harness, ['Current project', 'Earlier discussion']);
  const url = harness.url + '/chats/' + selected.id;
  await page.goto(url);
  await message.fill('Keep this draft.');
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  const history = page.getByRole('navigation', {name:'Conversations'});
  const options = (title: string) => history.getByRole('button', {name:'Options for ' + title, exact:true});
  const actions = history.getByRole('group', {name:'Chat options', exact:true});
  const newTitle = 'Project references';
  const trigger = options(other.title);
  await openChatOptions(trigger);
  async function expectBesideRow() {
    await expect(actions).toBeInViewport({ratio:1});
    const button = (await trigger.boundingBox())!;
    const panel = (await actions.boundingBox())!;
    const horizontalGap = Math.max(panel.x - (button.x + button.width), button.x - (panel.x + panel.width), 0);
    const verticalGap = Math.max(panel.y - (button.y + button.height), button.y - (panel.y + panel.height), 0);
    expect(Math.max(horizontalGap, verticalGap)).toBeLessThanOrEqual(12);
  }
  await expectBesideRow();
  await actions.getByRole('button', {name:'Rename', exact:true}).click();
  await expectBesideRow();
  await actions.getByRole('textbox', {name:'Conversation title'}).fill(newTitle);
  await actions.getByRole('button', {name:'Save', exact:true}).click();
  await expect(history.getByRole('link', {name:newTitle, exact:true})).toBeVisible();
  await expect(page).toHaveURL(url);
  await openChatOptions(options(newTitle));
  await actions.getByRole('button', {name:'Archive', exact:true}).click();
  await expect(history.getByRole('link', {name:newTitle, exact:true})).toHaveCount(0);
  await expect(history.getByRole('link', {name:selected.title, exact:true})).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(url);
  await page.getByRole('button', {name:'Archived', exact:true}).click();
  await openChatOptions(options(newTitle));
  await actions.getByRole('button', {name:'Restore', exact:true}).click();
  await expect(history.getByRole('link', {name:newTitle, exact:true})).toHaveCount(0);
  await page.getByRole('button', {name:'Back to recent', exact:true}).click();
  await expect(history.getByRole('link', {name:newTitle, exact:true})).toBeVisible();
  if (isMobile) await page.getByRole('button', {name:'Close navigation'}).click();
  await expect(page.getByRole('heading', {name:selected.title, exact:true})).toBeVisible();
  await expect(page).toHaveURL(url);
  await expect(message).toHaveValue('Keep this draft.');
});

test('sidebar search filters chats in the current view and survives opening the quick switcher', async ({page,harness,isMobile}) => {
  const [plan, design] = await seedChats(page.request, harness, ['Release plan', 'Design notes', 'Release archive'], 'Release archive');
  const text = 'The fallback palette uses ultramarine.';
  const messages = harness.url + '/api/v1/conversations/' + design.id + '/messages';
  const sent = await page.request.post(messages, {
    headers: { Origin: harness.origin }, data: { requestId: 'palette', text }
  });
  await expect(sent).toBeOK();
  const { messageId } = await sent.json();
  await page.goto(harness.url);
  const openNav = page.getByRole('button', {name:'Open navigation'});
  if (isMobile) await openNav.click();
  const search = page.getByRole('searchbox', {name:'Search chats'});
  const rows = page.getByRole('navigation', {name:'Conversations'}).getByRole('link');
  await search.fill('rELeAse');
  await expect(rows).toHaveText(['Release plan']);
  await expect(rows).toHaveAttribute('href', new URL(harness.url + '/chats/' + plan.id).pathname);
  const switcher = page.getByRole('button', {name:'Open quick switcher'});
  await switcher.click();
  const dialog = page.getByRole('dialog', {name:'Quick switcher'});
  await expect(dialog.getByRole('combobox')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(switcher).toBeFocused();
  await expect(search).toHaveValue('rELeAse');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(rows).toHaveCount(2);
  await page.getByRole('button', {name:'Archived', exact:true}).click();
  await search.fill('release');
  await expect(rows).toHaveText(['Release archive']);
  await search.fill('design');
  await expect(rows).toHaveCount(0);
  await page.getByRole('button', {name:'Back to recent', exact:true}).click();
  await search.fill('ultramarine');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Design notes');
  await expect(rows.first()).toContainText('ultramarine');
  const url = new URL(harness.url + '/chats/' + design.id + '#message-' + messageId);
  await expect(rows.first()).toHaveAttribute('href', url.pathname + url.hash);
  if (!isMobile) {
    const opened = page.context().waitForEvent('page');
    await rows.first().click({modifiers:['ControlOrMeta']});
    const tab = await opened;
    await expect(tab).toHaveURL(url.href);
    await expect(tab.locator('article.user')).toBeFocused();
    await tab.close();
    await expect(search).toHaveValue('ultramarine');
  }
  await rows.first().click();
  await expect(page).toHaveURL(url.href);
  await expect(page.locator('article.user')).toContainText(text);
  await expect(page.locator('article.user')).toBeFocused();
});

test('opens archived search excerpts across history pages and refocuses same-chat links', async ({page,harness,isMobile}) => {
  const [, chat] = await seedChats(page.request, harness, ['Current', 'Old notes'], 'Old notes');
  const earlier = { id:'10.2', role:'assistant', text:'Early lighthouse' };
  const latest = { id:'11.0', role:'user' as const, text:'Recent beacon' };
  chat.before = 10;
  chat.messages = [latest];
  await streamSnapshot(page, chat);
  await page.route('**/history?before=10&around=10', route => route.fulfill({json:{messages:[earlier], next:null}}));
  await page.route('**/conversations/search?*', route => {
    const query = new URL(route.request().url()).searchParams.get('q');
    const match = query === 'lighthouse' ? earlier : latest;
    const messageId = query === 'legacy' ? undefined : match.id;
    return route.fulfill({json:{results:[{ ...chat, snippet:match.text, messageId }]}});
  });
  await page.goto(harness.url);
  const openNav = page.getByRole('button', {name:'Open navigation'});
  const search = page.getByRole('searchbox', {name:'Search chats'});
  const result = page.getByRole('link', {name:/Old notes/});
  const url = harness.url + '/chats/' + chat.id;
  if (isMobile) await openNav.click();
  await page.getByRole('button', {name:'Archived', exact:true}).click();
  await search.fill('lighthouse');
  await expect(result).toContainText(earlier.text);
  await result.press('Enter');
  await expect(page).toHaveURL(url + '#message-' + earlier.id);
  const target = page.locator('article[data-message-id="10.2"]');
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
  if (isMobile) await openNav.click();
  await search.fill('beacon');
  await expect(result).toContainText(latest.text);
  await result.click();
  await expect(page).toHaveURL(url + '#message-' + latest.id);
  await expect(page.locator('article[data-message-id="11.0"]')).toBeFocused();
  await page.goBack();
  await expect(target).toBeFocused();
  if (isMobile) await openNav.click();
  await search.fill('legacy');
  await expect(result).toHaveAttribute('href', new URL(url).pathname);
  await result.click();
  await expect(page).toHaveURL(url);
  await expect(page.getByRole('heading', {name:chat.title})).toBeFocused();
});

test('the first Tab offers a way past chat history without opening the keyboard on load', async ({page,harness,message,isMobile}) => {
  const [chat] = await seedChats(page.request, harness, ['Project notes', 'Earlier chat']);
  await page.goto(harness.url + '/chats/' + chat.id);
  await expect(page.getByRole('heading', {name:chat.title})).toBeVisible();
  await expect(message).not.toBeFocused();
  const skip = page.getByRole('button', {name:'Skip to message box'});
  await page.keyboard.press('Tab');
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(message).toBeFocused();
  await page.keyboard.type('A draft');
  await expect(message).toHaveValue('A draft');
  if (isMobile) {
    await page.getByRole('button', {name:'Open navigation'}).tap();
    await expect(skip).toHaveCount(0);
    await expect(page.getByRole('button', {name:'Close navigation'})).toBeFocused();
  }
});

test('quick switcher finds recent and archived chats and preserves per-chat drafts', async ({page,harness,message}) => {
  const titles = ['Deployment notes', ...Array.from({ length: 7 }, (_, i) => 'Iteration ' + (i + 1))];
  const [archived] = await seedChats(page.request, harness, titles, 'Deployment notes');
  await page.goto(harness.url);
  await expect(page.getByRole('heading', {name:'Iteration 7'})).toBeVisible();
  const dialog = page.getByRole('dialog', {name:'Quick switcher'});
  const search = dialog.getByRole('combobox');
  await message.fill('Keep these edits.');
  await message.press('Meta+k');
  await page.keyboard.type('iteration');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('iteration');
  await expect(message).toHaveValue('Keep these edits.');
  await search.fill('');
  await expect(dialog.getByRole('option', {name:/Iteration 1/})).toHaveCount(0);
  await search.fill('iteration');
  await expect(dialog.getByRole('option')).toHaveCount(7);
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(page.getByRole('heading', {name:'Iteration 6'})).toBeVisible();
  await expect(message).toHaveValue('');

  await page.keyboard.press('Control+k');
  await search.fill('deployment');
  await dialog.getByRole('option', {name:/Deployment notes/}).click();
  await expect(page.getByRole('heading', {name:'Deployment notes'})).toBeVisible();
  await expect(page).toHaveURL(harness.url + '/chats/' + archived.id);
  await expect(message).toBeDisabled();
  await expect(page.getByRole('button', {name:'Skip to message box'})).toHaveCount(0);
  await page.keyboard.press('Control+k');
  await search.fill('iteration 7');
  await search.press('Enter');
  await expect(message).toHaveValue('Keep these edits.');
  await expect(message).toBeFocused();
});

test('quick switcher opens actions and slash commands without submitting the draft', async ({page,harness,isMobile,message}) => {
  const posts = conversationPosts(page);
  await openWorkspace(page, harness);
  const dialog = page.getByRole('dialog', {name:'Quick switcher'});
  const search = dialog.getByRole('combobox');
  const trigger = page.getByRole('button', {name:'Open quick switcher'});
  async function openSwitcher() {
    if (isMobile && !await trigger.isVisible()) await page.getByRole('button', {name:'Open navigation'}).click();
    await trigger.click();
  }
  await message.fill('An open question.');
  await message.evaluate((box: HTMLTextAreaElement) => box.setSelectionRange(3, 7, 'backward'));
  await message.press('Control+k');
  await expect(search).toBeFocused();
  await search.press('Control+k');
  await expect(dialog).toBeHidden();
  await expect(message).toBeFocused();
  // A focused composer can still lose keystrokes if the caret stayed in the dialog.
  await page.keyboard.type('unsent');
  await expect(message).toHaveValue('An unsent question.');
  await openSwitcher();
  await search.fill('no-matching-result-9382');
  await expect(dialog.getByRole('option')).toHaveCount(0);
  await search.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await openSwitcher();
  await search.fill('settings');
  await dialog.getByRole('option', {name:'Open settings /settings', exact:true}).click();
  await expect(page.getByRole('dialog', {name:'Settings', exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await openSwitcher();
  await search.fill('/session');
  await search.press('Enter');
  await expect(page.getByRole('dialog', {name:'Session info'})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(message).toHaveValue('An unsent question.');

  await message.fill('/model');
  await message.press('Enter');
  await expect(page.getByRole('dialog', {name:'Runtime settings'})).toBeVisible();
  await expect(message).toHaveValue('');
  expect(posts).toHaveLength(0);
});

test('composer slash suggestions complete, dismiss and run commands without sending a message', async ({page,harness,isMobile,message}) => {
  const posts = conversationPosts(page);
  await openWorkspace(page, harness);
  const list = page.getByRole('listbox', {name:'Slash commands'});
  const session = page.getByRole('dialog', {name:'Session info'});

  await message.fill('/ses');
  await expect(list.getByRole('option', {name:/\/session/})).toBeVisible();
  await expect(message).toBeFocused();
  await message.press('Escape');
  await expect(list).toBeHidden();
  await expect(message).toHaveValue('/ses');
  await message.press('s');
  await expect(list).toBeVisible();
  await message.press('Tab');
  await expect(message).toHaveValue('/session');
  await expect(message).toBeFocused();
  await expect(list).toBeHidden();
  await expect(session).toBeHidden();

  await message.fill('/s');
  const selected = list.getByRole('option', {selected:true});
  const first = await selected.getAttribute('id');
  await message.press('ArrowDown');
  await expect(selected).not.toHaveAttribute('id', first!);
  const target = (await selected.textContent())!.includes('/session') ? session : page.getByRole('dialog', {name:'Settings', exact:true});
  await message.press('Enter');
  await expect(target).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(message).toHaveValue('');

  await message.fill('/ses');
  const option = list.getByRole('option', {name:/\/session/});
  if (isMobile) await option.tap();
  else await option.click();
  await expect(session).toBeVisible();
  await page.keyboard.press('Escape');
  expect(posts).toHaveLength(0);

  await message.fill('/unknown');
  await expect(list).toBeHidden();
  await message.press(isMobile ? 'Enter' : 'Shift+Enter');
  await message.press('End');
  await message.pressSequentially('/session');
  await expect(list).toBeHidden();
  if (isMobile) await page.getByRole('button',{name:'Send',exact:true}).click();
  else await message.press('Enter');
  await expect(page.locator('article.user .plain')).toHaveText('/unknown\n/session');
  await expect(session).toBeHidden();
});

test('runtime choices support keyboard navigation and pointer dismissal',async ({page,harness}) => {
  await openWorkspace(page, harness);
  const trigger = page.getByRole('button',{name:/Runtime settings/});
  const panel = page.getByRole('dialog',{name:'Runtime settings'});
  await trigger.focus();
  await trigger.press('Enter');
  await expect(panel).toBeVisible();
  const model = panel.getByRole('combobox',{name:'Model'});
  await expect(model).toHaveValue('faux/faux-1');
  await expect(panel.getByRole('combobox', {name:'Profile', exact:true})).toHaveCount(0);
  await expect(trigger).toHaveAccessibleName('Runtime settings, Local echo, No workspace');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.locator('[data-pipal-region="header"]').click();
  await expect(panel).toBeHidden();
});

test('appearance remembers each palette and follows the system when selected', async ({page,harness}) => {
  await page.emulateMedia({colorScheme:'light'});
  // Exercise the base colors without any extension palettes.
  await page.goto(harness.url);
  await page.evaluate(() => {
    const prefix = document.querySelector<HTMLScriptElement>('script[data-extension-prefix]')!.dataset.extensionPrefix!;
    for (const tag of document.querySelectorAll<HTMLElement>('meta[name="pipal-theme"][data-extension]')) {
      localStorage.setItem(prefix + tag.dataset.extension, '1');
    }
  });
  await openWorkspace(page, harness);
  await sendMessage(page, 'Check transcript size.');
  await expect(page.locator('.transcript article.user .plain')).toHaveCSS('font-size','16px');
  const reply = page.locator('.transcript .markdown p');
  await expect(reply).toHaveText('Local echo: Check transcript size.');
  await expect(reply).toHaveCSS('font-size','16px');
  const root = page.locator('html');
  const appearance = page.getByRole('button',{name:'Appearance',exact:true});
  const panel = page.getByRole('dialog',{name:'Appearance',exact:true});
  const modes = panel.getByRole('group',{name:'Color mode',exact:true});
  const system = modes.getByRole('radio',{name:'System',exact:true});
  const dark = modes.getByRole('radio',{name:'Dark',exact:true});
  const light = modes.getByRole('radio',{name:'Light',exact:true});
  const darkThemes = panel.getByRole('group',{name:'Dark theme',exact:true});
  const lightThemes = panel.getByRole('group',{name:'Light theme',exact:true});
  const midnight = darkThemes.getByRole('radio',{name:'Midnight',exact:true});
  const ocean = lightThemes.getByRole('radio',{name:'Ocean',exact:true});
  const rounded = panel.getByRole('radio',{name:'Rounded',exact:true});

  await appearance.click();
  await expect(system).toBeChecked();
  await expect(root).not.toHaveAttribute('data-palette');
  await expect(root).toHaveCSS('background-color','rgb(255, 255, 255)');
  const logo = page.locator('.assistant-name .brand-mark');
  await expect(logo).toHaveCSS('background-image', /logo\.svg/);
  await dark.check();
  await expect(root).toHaveCSS('background-color','rgb(25, 26, 28)');
  await expect(logo).toHaveCSS('background-image', /logo-dark\.svg/);
  await expect(darkThemes).toHaveCount(0);
  await expect(lightThemes).toHaveCount(0);

  // Exercise palettes supplied by an extension through the same head catalog as the build.
  await page.route(harness.url + '/chats/**', async route => {
    const response = await route.fetch();
    const tags = [
      '<meta name="pipal-theme" data-scheme="light" data-label="Ocean" content="ocean">',
      '<meta name="pipal-theme" data-scheme="dark" data-label="Midnight" content="midnight">',
      '<style>[data-palette="midnight"]{--palette-bg:#1f1f28}[data-palette="ocean"]{--palette-bg:#fdf6e3}</style>'
    ].join('');
    const body = (await response.text()).replace('<head>', '<head>' + tags);
    await route.fulfill({response, body});
  });
  await page.reload();
  await appearance.click();
  await expect(darkThemes.locator('[data-palette="midnight"]')).toHaveCSS('background-color','rgb(31, 31, 40)');
  await expect(lightThemes.locator('[data-palette="ocean"]')).toHaveCSS('background-color','rgb(253, 246, 227)');
  await midnight.check();
  await expect(dark).toBeChecked();
  await expect(root).toHaveCSS('background-color','rgb(31, 31, 40)');
  await ocean.check();
  await expect(light).toBeChecked();
  await expect(root).toHaveCSS('background-color','rgb(253, 246, 227)');
  await rounded.check();
  await expect(page.locator('.composer')).toHaveCSS('border-top-left-radius','6px');
  await page.emulateMedia({colorScheme:'dark'});
  await page.reload();
  await expect(root).toHaveCSS('background-color','rgb(253, 246, 227)');

  await appearance.click();
  await expect(light).toBeChecked();
  await expect(rounded).toBeChecked();
  await expect(reply).toHaveCSS('font-size','16px');
  await expect(ocean).toBeChecked();
  await system.check();
  await expect(root).toHaveCSS('background-color','rgb(31, 31, 40)');
  await page.emulateMedia({colorScheme:'light'});
  await expect(root).toHaveCSS('background-color','rgb(253, 246, 227)');
  await expect(system).toBeChecked();
});

test('/session opens session info without adding a conversation or message', async ({page,harness,isMobile,message}) => {
  const posts = conversationPosts(page);
  await openWorkspace(page, harness);
  const dialog = page.getByRole('dialog', {name:'Session info', exact:true});
  await message.fill('/session');
  await message.press('Enter');
  await expect(dialog).toContainText('Send a message to start a session.');
  await page.keyboard.press('Escape');
  await expect(message).toBeFocused();
  await expect(message).toHaveValue('');
  expect(posts).toHaveLength(0);

  await sendMessage(page, 'Count this turn.');
  await expect(page.locator('.markdown')).toHaveText('Local echo: Count this turn.');
  await expect(page.locator('main footer').getByRole('status')).toHaveText(/Connected · idle/);
  await sendMessage(page, '/session');
  const messages = dialog.locator('section').filter({has:page.getByRole('heading', {name:'Messages'})});
  await expect(messages.locator('dd')).toHaveText(['3', '1', '1', '0', '0', '1']);
  const id = new URL(page.url()).pathname.split('/').at(-1)!;
  await expect(dialog.locator('.identity')).toContainText(id);
  await expect(dialog.getByText(/exclude automatic chat titles/)).toBeVisible();
  await expect(dialog.getByRole('heading', {name:'Cumulative tokens'})).toBeVisible();
  await expect(dialog.getByRole('heading', {name:'Cache activity'})).toBeVisible();
  const usage = dialog.getByRole('table', {name:'Usage in this chat'});
  await expect(usage).toContainText('faux-1');
  await page.route('**/session-info', async route => {
    const response = await route.fetch();
    const info = await response.json();
    info.tools = [{ tool:'lookup', input:0, cached:0, cacheWrite:0, output:0, cost:0.054 }];
    info.cost += 0.054;
    await route.fulfill({ json: info });
  }, { times: 1 });
  const refreshed = page.waitForResponse(response => response.url().endsWith('/session-info') && response.ok());
  await dialog.getByRole('button', {name:'Refresh statistics'}).click();
  await refreshed;
  await expect(usage.getByRole('row', {name:/Tool · lookup/})).toContainText('$0.054');
  await expect(dialog.locator('.metrics')).toContainText('$0.054');
  await dialog.getByRole('button', {name:'Close session info'}).click();

  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  await openChatOptions(page.getByRole('navigation', {name:'Conversations'}).getByRole('button', {name:/^Options for /}));
  await page.getByRole('button', {name:'Archive', exact:true}).click();
  if (isMobile) await page.getByRole('button', {name:'Close navigation'}).click();
  await expect(message).toBeDisabled();
  const trigger = page.getByRole('button', {name:/Context window,/});
  await trigger.click();
  const card = page.getByRole('dialog', {name:'Context window'});
  await expect(card).toContainText('In context');
  await expect(card).toContainText('faux-1');
  await card.getByRole('button', {name:'Session stats'}).click();
  await expect(messages.locator('dd').first()).toHaveText('3');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect(posts).toEqual([harness.url + '/api/v1/conversations']);
});

test('only a current session info request can lock the workspace', async ({page,harness,message}) => {
  const [chat] = await seedChats(page.request, harness, ['Session expiry']);
  await page.goto(harness.url + '/chats/' + chat.id);
  const dialog = page.getByRole('dialog', {name:'Session info', exact:true});
  const expired = { status:401, json:{error:'Session expired.'} };
  const pending = page.waitForEvent('requestfailed', request => request.url().endsWith('/session-info'));
  const held = Promise.withResolvers<Route>();
  await page.route('**/session-info', route => held.resolve(route), {times:1});
  await message.fill('/session');
  await message.press('Enter');
  const first = await held.promise;
  await dialog.getByRole('button', {name:'Close session info'}).click();
  expect((await pending).failure()?.errorText).toMatch(/abort/i);
  await first.fulfill(expired);

  await page.route('**/session-info', route => route.fulfill(expired));
  await message.fill('/session');
  await message.press('Enter');
  await expect(page.getByLabel('Access token')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Session expired.');
});

test('offers ChatGPT credit settings only for a connected plan that reached its limit', async ({page,harness}) => {
  const [chat] = await seedChats(page.request, harness, ['Quota']);
  let connected = true;
  const model = 'openai/test';
  await page.route('**/api/v1/providers/openai/status', route => route.fulfill({json:{enabled:connected, connected}}));
  await page.route('**/api/v1/models', route => route.fulfill({json:[
    {id:model, name:'Test', provider:'openai', reasoning:false, thinkingLevels:[]}
  ]}));
  await openSnapshot(page, harness, {...chat, model, status:'failed', error:'model error', failureReason:'quota'});
  const alert = page.getByRole('alert').filter({hasText:'usage limit'});
  const usage = alert.getByRole('link', {name:'Manage usage and credits'});
  await expect(usage).toHaveAttribute('href', 'https://chatgpt.com/settings/usage');
  await expect(usage).toHaveAttribute('rel', 'noopener noreferrer');
  connected = false;
  await page.reload();
  await expect(alert).toBeVisible();
  await expect(usage).toHaveCount(0);
});

test('/login opens provider setup without submitting a chat message', async ({page,harness,isMobile,message}) => {
  let connected = false;
  let started = false;
  let failNextPoll = true;
  let additionalModel = false;
  const model = 'openai/test-model';
  const provider = harness.url + '/api/v1/providers/openai/';
  const authorize = 'https://auth.openai.com/api/accounts/authorize?state=test-only';
  const callback = 'http://127.0.0.1:1455/auth/callback?code=fixture&state=test-only&client_id=fixture-client';
  let callbackPosts = 0;
  let profiles: { id: number; email: string }[] = [];
  let failSavedLogin = true;
  const status = () => ({
    connected, enabled:true, model:connected ? model : '', profiles,
    ...(started && !connected && { attempt:{id:'test',status:'ready',url:authorize} })
  });
  await page.route(provider+'status',route => {
    if (started && failNextPoll) {
      failNextPoll = false;
      return route.fulfill({status:503, json:{error:'Temporary sign-in status failure.'}});
    }
    return route.fulfill({json:status()});
  });
  await page.route(provider+'login',route => {
    expect(route.request().postDataJSON()).toEqual({ profile: profiles.length ? 2 : null });
    if (profiles.length && failSavedLogin) {
      failSavedLogin = false;
      return route.fulfill({json:{...status(),attempt:{id:'test',status:'failed',error:'Code expired.'}}});
    }
    started=true;
    return route.fulfill({json:status()});
  });
  await page.route(provider+'profiles/1',route => {
    expect(route.request().method()).toBe('DELETE');
    profiles = profiles.slice(1);
    return route.fulfill({ json:status() });
  });
  await page.route(provider+'login/test/callback',async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({callback});
    callbackPosts++;
    if (!isMobile && callbackPosts === 1) return route.fulfill({status:503, json:{error:'Please try again.'}});
    connected = true; await route.fulfill({json:status()});
  });
  const disconnect = Promise.withResolvers<void>();
  await page.route(provider+'connection',async route => {
    expect(route.request().method()).toBe('DELETE');
    await disconnect.promise;
    connected = false;
    started = false;
    profiles = [1, 2].map(id => ({ id, email: 'alice@example.org' }));
    await route.fulfill({json:{...status(),revoked:!isMobile}});
  });
  await page.route('**/api/v1/models',route => route.fulfill({json:[
    {id:'faux/faux-1',name:'Local echo',provider:'faux',reasoning:false,thinkingLevels:[]},
    ...(connected ? [{id:model,name:'Test model',provider:'openai',reasoning:additionalModel,thinkingLevels:additionalModel ? ['high'] : []}] : []),
    ...(connected && additionalModel ? [{id:'openai/new-model',name:'New model',provider:'openai',reasoning:false,thinkingLevels:[]}] : [])
  ]}));
  await page.route('**/api/v1/agent', async route => {
    if (!connected) return route.fallback();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const agent = await response.json() as { model: string };
    await route.fulfill({response, json:{...agent, model}});
  });
  const posts = conversationPosts(page);
  await openWorkspace(page, harness);
  await message.fill('/login');
  await message.press('Enter');
  const dialog = page.getByRole('dialog',{name:'ChatGPT connection'});
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button',{name:'Continue with ChatGPT'}).click();
  await expect(dialog.getByRole('link',{name:'Continue to OpenAI'})).toHaveAttribute('href',authorize);
  const redirectField = dialog.getByLabel('Return link');
  await expect(redirectField).toBeVisible();
  await expect(dialog.getByText(/This site can’t be reached/)).toBeVisible();
  const statusError = dialog.getByText('Temporary sign-in status failure.');
  await expect(statusError).toBeVisible();
  await expect(statusError).toBeHidden();
  const paste = (value: string) => redirectField.evaluate((field, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    field.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
  }, value);
  const pasteButton = dialog.getByRole('button', {name:'Paste and connect'});
  await page.evaluate(() => { navigator.clipboard.readText = async () => { throw new Error('Denied'); }; });
  await pasteButton.click();
  await expect(dialog.getByRole('alert')).toContainText('Paste the return link manually');
  await paste('unrelated clipboard text');
  await expect(dialog.getByRole('alert')).toContainText('Copy the entire address');
  await paste(callback.replace('test-only', 'previous-attempt'));
  await expect(dialog.getByRole('alert')).toContainText('another sign-in');
  expect(callbackPosts).toBe(0);
  if (isMobile) {
    await page.evaluate(link => { navigator.clipboard.readText = async () => link; }, callback);
    await pasteButton.click();
  } else {
    await paste(callback.replace('http://', ''));
    await expect(dialog.getByRole('alert')).toHaveText('Please try again.');
    await dialog.getByRole('button',{name:'Finish connecting'}).click();
  }
  await dialog.getByRole('button',{name:'Done'}).click();
  expect(callbackPosts).toBe(isMobile ? 1 : 2);
  await expect(page.getByRole('button',{name:'Runtime settings, Test model, No workspace'})).toBeVisible();
  await expect(page.getByRole('link',{name:'Manage usage'})).toBeHidden();
  await page.reload();
  await page.getByRole('button',{name:'Runtime settings, Test model, No workspace'}).click();
  const runtime = page.getByRole('dialog',{name:'Runtime settings'});
  await expect(runtime.getByRole('link',{name:'Manage usage'})).toHaveAttribute('href','https://chatgpt.com/settings/usage');
  const selectedModel = runtime.getByRole('combobox',{name:'Model'});
  await expect(selectedModel).toHaveValue(model);
  await page.keyboard.press('Escape');
  additionalModel = true;
  await page.getByRole('button',{name:/Runtime settings/}).click();
  await expect(selectedModel.getByRole('option', {name:'New model'})).toHaveCount(1);
  await expect(runtime.getByRole('combobox',{name:'Thinking'}).getByRole('option',{name:'High'})).toHaveCount(1);
  await page.keyboard.press('Escape');
  expect(posts).toHaveLength(0);
  await expect(message).toHaveValue('');
  await message.fill('Keep this draft on ChatGPT.');
  if (isMobile) await page.getByRole('button',{name:'Open navigation'}).click();
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  const settings = page.getByRole('dialog',{name:'Settings',exact:true});
  const manage = settings.getByRole('button',{name:'Manage connection'});
  await manage.click();
  await expect(dialog.getByRole('button',{name:'Disconnect from Pipal'})).toBeVisible();
  await expect(dialog.getByText(/weekly limit to 100%/)).toBeVisible();
  await expect(dialog.getByRole('link', {name:'Manage usage and credits'})).toHaveAttribute('href', 'https://chatgpt.com/settings/usage');
  await dialog.getByRole('button',{name:'Done'}).click();
  await expect(manage).toBeFocused();
  await manage.click();
  await dialog.getByRole('button',{name:'Disconnect from Pipal'}).click();
  try {
    await expect(dialog.getByRole('button',{name:'Done'})).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
  } finally {
    disconnect.resolve();
  }
  await expect(dialog.getByRole('button',{name:'Continue with ChatGPT'})).toBeVisible();
  if (isMobile) await expect(dialog.getByRole('alert')).toContainText('ChatGPT Settings');
  else await expect(dialog.getByRole('alert')).toHaveCount(0);
  const saved = dialog.getByRole('group', { name:'ChatGPT account' });
  const firstAccount = saved.getByRole('radio', { name:'Connection 1 alice@example.org' });
  const secondAccount = saved.getByRole('radio', { name:'Connection 2 alice@example.org' });
  const forget = dialog.getByRole('button', { name:'Forget connection' });
  await expect(firstAccount).toBeChecked();
  await firstAccount.press('ArrowDown');
  await expect(secondAccount).toBeChecked();
  await dialog.getByRole('button',{name:'Continue with ChatGPT'}).click();
  await expect(dialog.getByText('Code expired.')).toBeVisible();
  await expect(secondAccount).toBeChecked();
  await saved.getByRole('radio', {name:'Use a different account'}).check();
  await expect(forget).toBeHidden();
  await firstAccount.check();
  await forget.click();
  await expect(secondAccount).toBeChecked();
  expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByRole('button',{name:'Continue with ChatGPT'}).click();
  await expect(dialog.getByRole('link',{name:/Continue to OpenAI/})).toBeVisible();
  await page.route(provider+'login/test',route => { started=false; return route.fulfill({json:{ok:true}}); });
  await dialog.getByRole('button',{name:'Cancel sign-in'}).click();
  await expect(dialog).toBeHidden();
  await expect(settings.getByRole('button',{name:'Connect ChatGPT'})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  if (isMobile) await page.getByRole('button', {name:'Close navigation'}).click();
  await expect(message).toHaveValue('Keep this draft on ChatGPT.');
  await expect(page.getByRole('button', {name:'Send', exact:true})).toBeDisabled();
  await page.getByRole('button', {name:'Choose a model', exact:true}).click();
  await expect(selectedModel).toHaveValue(model);
  await selectedModel.selectOption({label:'Local echo'});
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', {name:'Send', exact:true})).toBeEnabled();
});

test.describe('conversation settings', () => {
  test.use({runtime:'openai_model = "gpt-5.4"\napi_models = ["opencode-go/kimi-k3"]'});

  test('shows Go billing and keeps scheduling out of user-started Go chats', async ({page,harness,message,isMobile}) => {
    let checks = 0;
    await page.route('**/providers/opencode-go/usage', route => {
      checks++;
      const window = { percent: 20, limited: false, resetsAt: Date.now() + 3_600_000 };
      return route.fulfill({ json: { rolling: window, weekly: { ...window, percent: 100, limited: true }, monthly: window } });
    });
    const [chat] = await seedChats(page.request, harness, ['Review code']);
    await page.goto(harness.url + '/chats/' + chat.id);
    const trigger = page.getByRole('button', {name:/Runtime settings/});
    await trigger.click();
    const panel = page.getByRole('dialog', {name:'Runtime settings'});
    const model = panel.getByRole('combobox', {name:'Model'});
    await model.selectOption('opencode-go/kimi-k3');
    await expect(panel).toContainText('Use balance');
    await expect(panel).not.toContainText('scheduled prompts');
    await panel.getByRole('button', {name:'Switch to OpenCode Go'}).click();
    await expect(model).toHaveValue('opencode-go/kimi-k3');
    await expect(panel).toContainText('overage charges');
    const check = panel.getByRole('button', {name:'Check usage'});
    await expect(check).toBeVisible();
    expect(checks).toBe(0);
    await check.click();
    await expect(panel.getByRole('row', {name:/Weekly/})).toContainText('100%');
    await expect(panel.locator('time')).toHaveCount(3);
    expect(checks).toBe(1);
    await page.keyboard.press('Escape');
    await message.fill('Review the change.');
    await expect(page.getByRole('button', {name:'Schedule message'})).toHaveCount(0);
    if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
    await openChatOptions(page.getByRole('button', {name:'Options for Review code'}));
    await page.getByRole('button', {name:'Routines', exact:true}).click();
    const dialog = page.getByRole('dialog', {name:'Routines'});
    await expect(dialog).toContainText('Choose another model');
    await expect(dialog.getByRole('button', {name:'New routine'})).toHaveCount(0);
  });

  test('keeps an unsent draft on its original model when another tab changes the chat', async ({page,harness,message}) => {
    const [chat] = await seedChats(page.request, harness, ['Pinned draft']);
    await page.goto(harness.url + '/chats/' + chat.id);
    await message.fill('Stay here.');
    await expect(await page.request.patch(harness.url + '/api/v1/conversations/' + chat.id, {
      headers: { Origin: harness.origin }, data: { model: 'faux/faux-1' }
    })).toBeOK();
    const confirm = page.getByRole('button', {name:'Use Local echo'});
    await expect(confirm).toBeVisible();
    await page.reload();
    await expect(confirm).toBeVisible();
    await expect(page.getByRole('button', {name:'Send', exact:true})).toBeDisabled();
    await message.press('Control+Enter');
    await expect(message).toHaveValue('Stay here.');
    await confirm.click();
    await message.press('Control+Enter');
    await expect(page.locator('.markdown')).toHaveText('Local echo: Stay here.');
  });

  test('keeps a scheduled draft for review after another tab switches models', async ({page,harness,message}) => {
    const [chat] = await seedChats(page.request, harness, ['Schedule draft']);
    const url = harness.url + '/api/v1/conversations/' + chat.id;
    await page.goto(harness.url + '/chats/' + chat.id);
    const prompt = 'Review the release checklist';
    await message.fill(prompt);
    await page.getByRole('button', { name: 'Schedule message', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Schedule message' });
    const save = dialog.getByRole('button', { name: 'Schedule message' });
    await expect(save).toBeVisible();
    expect(await page.request.patch(url, { headers: { Origin: harness.origin }, data: { model: 'faux/faux-1' } })).toBeOK();
    await save.click();
    await expect(dialog.getByRole('alert')).toContainText('model changed');
    await expect(dialog.getByLabel('Prompt', {exact:true})).toHaveValue(prompt);
    expect(await (await page.request.get(url + '/routines')).json()).toEqual([]);
    await dialog.getByRole('button', {name:'Use Local echo'}).click();
    await save.click();
    await expect(page.getByRole('heading', {name:prompt})).toBeVisible();
    expect(await (await page.request.get(url + '/routines')).json()).toMatchObject([{prompt}]);
  });

  test('changes model and thinking level on an existing conversation', async ({page,harness}) => {
    await openWorkspace(page, harness);
    const trigger = page.getByRole('button',{name:/Runtime settings/});
    await expect(trigger).toHaveAccessibleName('Runtime settings, GPT-5.4, No workspace, thinking Auto');
    await trigger.click();
    const panel = page.getByRole('dialog',{name:'Runtime settings'});
    const model = panel.getByRole('combobox',{name:'Model'});
    const thinking = panel.getByRole('combobox',{name:'Thinking'});
    await model.selectOption({label:'Local echo'});
    await page.keyboard.press('Escape');
    await sendMessage(page, 'Keep this message.');
    await expect(page.locator('.markdown')).toHaveText('Local echo: Keep this message.');
    await trigger.click();
    const patches: unknown[] = [];
    page.on('request', request => {
      if (request.method() === 'PATCH' && request.url().includes('/conversations/')) patches.push(request.postDataJSON());
    });
    await model.selectOption({label:'GPT-5.4'});
    const cancel = panel.getByRole('button', {name:'Cancel', exact:true});
    await expect(cancel).toBeFocused();
    await expect(panel).toContainText('scheduled prompts');
    await cancel.click();
    await expect(model).toBeFocused();
    await expect(model).toHaveValue('faux/faux-1');
    await model.selectOption({label:'GPT-5.4'});
    await page.keyboard.press('Escape');
    await trigger.click();
    await expect(model).toHaveValue('faux/faux-1');
    expect(patches).toEqual([]);
    await model.selectOption({label:'GPT-5.4'});
    await panel.getByRole('button', {name:'Switch to OpenAI API'}).click();
    await expect(thinking).toBeEnabled();
    expect(patches).toEqual([{model:'openai/gpt-5.4',expectedModel:'faux/faux-1'}]);
    await expect(panel).toContainText('OpenAI API billing');
    await thinking.selectOption({label:'High'});
    await expect(thinking).toHaveValue('high');
    await page.reload();
    await expect(trigger).toHaveAccessibleName('Runtime settings, GPT-5.4, No workspace, thinking High');
    await expect(page.locator('.markdown')).toHaveText('Local echo: Keep this message.');
    await trigger.click();
    await expect(thinking).toHaveValue('high');
    await model.selectOption({label:'Local echo'});
    await expect(trigger).toHaveAccessibleName('Runtime settings, Local echo, No workspace');
    await expect(thinking).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
});

test('configures a recurring local service check in a chat', async ({ page, harness, isMobile }) => {
  test.skip(!['linux', 'darwin'].includes(process.platform), 'Local service checks require systemd or launchd');
  const [chat] = await seedChats(page.request, harness, ['Service watch']);
  await page.goto(harness.url + '/chats/' + chat.id);
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await openChatOptions(page.getByRole('button', { name: 'Options for Service watch' }));
  await page.getByRole('button', { name: 'Routines', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'New routine' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Watch the web server');
  await dialog.getByLabel('Prompt', { exact: true }).fill('Report the state change.');
  await dialog.getByLabel('Run prompt').selectOption('service');
  const create = dialog.getByRole('button', { name: 'Create routine' });
  await expect(create).toBeDisabled();
  await dialog.getByLabel('Service name').fill('caddy');
  await dialog.getByLabel('Service scope').selectOption('user');
  await expect(dialog.getByRole('status')).toContainText('Next check');
  await expect(dialog.locator('time:visible')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'More checks' }).press('Enter');
  await expect(dialog.locator('time:visible')).toHaveCount(3);
  await expect(dialog.getByText(/Your time/)).toHaveCount(0);
  const otherZone = await page.evaluate(() => new Date().getTimezoneOffset() === -330 ? 'UTC' : 'Asia/Kolkata');
  await dialog.getByLabel('Timezone').fill(otherZone);
  await expect(dialog.getByText(/^Your time ·/)).toHaveCount(3);
  await dialog.getByRole('button', { name: 'Show less' }).click();
  await expect(dialog.locator('time')).toHaveCount(1);
  await create.click();
  await expect(dialog.getByText('Watching caddy · User service')).toBeVisible();
  await dialog.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(dialog.getByLabel('Run prompt')).toHaveValue('service');
  await expect(dialog.getByLabel('Service name')).toHaveValue('caddy');
  await expect(dialog.getByLabel('Service scope')).toHaveValue('user');
  // The unchanged schedule keeps its stored next check.
  await expect(dialog.locator('time')).toHaveCount(1);
  await expect(dialog.getByRole('button', { name: 'More checks' })).toHaveCount(0);
  await dialog.getByLabel('Run prompt').selectOption('schedule');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(dialog.getByText('Next run', { exact: false })).toBeVisible();
  const [routine] = await (await page.request.get(harness.url + '/api/v1/conversations/' + chat.id + '/routines')).json();
  expect(routine.condition).toBeUndefined();
});

test('adds days to a weekly routine without changing its local time or timezone', async ({ page, harness, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
  const [chat] = await seedChats(page.request, harness, ['Team reports']);
  await page.goto(harness.url + '/chats/' + chat.id);
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await openChatOptions(page.getByRole('button', { name: 'Options for Team reports' }));
  await page.getByRole('button', { name: 'Routines', exact: true }).click();
  const form = page.getByRole('dialog');
  const button = (name: string) => form.getByRole('button', { name, exact: true });
  const frequency = form.getByRole('combobox', { name: 'Schedule', exact: true });
  const time = form.getByLabel('Local time');
  const zone = form.getByLabel('Timezone');
  await button('New routine').click();
  await form.getByLabel('Name', { exact: true }).fill('Roundup');
  await form.getByLabel('Prompt', { exact: true }).fill('List outstanding questions.');
  await time.fill('16:35');
  await zone.fill('Asia/Kolkata');
  await frequency.selectOption('weekly');
  await expect(button('Monday')).toHaveAttribute('aria-pressed', 'true');
  await button('Monday').press('ArrowRight');
  await expect(button('Tuesday')).toBeFocused();
  await page.keyboard.press('Space');
  await button('Monday').press('Enter');
  await button('Thursday').press('Space');
  await expect(button('Thursday')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(zone).toBeFocused();
  await frequency.selectOption('cron');
  await expect(form.getByLabel('Cron expression')).toHaveValue('35 16 * * 2,4');
  await frequency.selectOption('weekly');
  await button('Tuesday').click();
  await button('Thursday').click();
  await expect(form.getByRole('alert')).toHaveText('Choose at least one day.');
  await expect(form.getByRole('alert')).toBeInViewport();
  await expect(button('Create routine')).toBeDisabled();
  await button('Saturday').click();
  await button('Sunday').click();
  await expect(form.getByRole('status')).toContainText('Next run');
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await frequency.selectOption('cron');
  const cron = form.getByLabel('Cron expression');
  await expect(cron).toHaveValue('35 16 * * 0,6');
  // A saved custom expression can use a different order and spacing.
  const expression = '35  16 * * 6,7';
  for (const typed of ['05  08 * * 7', '15 8 * * 1-5']) {
    await cron.fill(typed);
    await frequency.selectOption('daily');
    await frequency.selectOption('cron');
    await expect(cron).toHaveValue(typed);
  }
  await cron.fill(expression);
  await frequency.selectOption('weekly');
  await frequency.selectOption('cron');
  await expect(cron).toHaveValue(expression);
  await button('Create routine').click();
  await expect(form.getByText('Sat, Sun at 16:35 · Asia/Kolkata')).toBeVisible();
  await button('Edit').click();
  await expect(button('Saturday')).toHaveAttribute('aria-pressed', 'true');
  await expect(button('Sunday')).toHaveAttribute('aria-pressed', 'true');
  await expect(time).toHaveValue('16:35');
  await expect(zone).toHaveValue('Asia/Kolkata');
  await frequency.selectOption('once');
  const once = form.getByLabel('Local date and time');
  await once.fill('2035-01-21T' + (await once.inputValue()).slice(11));
  await frequency.selectOption('weekly');
  await expect(time).toHaveValue('16:35');
  await button('Sunday').press('Space');
  await button('Sunday').press('Space');
  await form.getByLabel('Name', { exact: true }).fill('Updated roundup');
  await button('Save changes').click();
  await expect(form.getByText('Updated roundup')).toBeVisible();
  const [routine] = await (await page.request.get(harness.url + '/api/v1/conversations/' + chat.id + '/routines')).json();
  expect(routine.schedule.expression).toBe(expression);
});

test('creates and manages routines in a chat and delivers a one-off while the workspace is closed', async ({ page, harness, isMobile }) => {
  const [chat, other] = await seedChats(page.request, harness, ['Routine test', 'Other chat']);
  const chatUrl = harness.url + '/chats/' + chat.id;
  const api = harness.url + '/api/v1/conversations/' + chat.id;
  await page.goto(chatUrl);
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await openChatOptions(page.getByRole('button', { name: 'Options for Routine test' }));
  await page.getByRole('button', { name: 'Routines', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Routines', exact: true });
  const newRoutine = dialog.getByRole('button', { name: 'New routine' });
  await newRoutine.click();
  const form = page.getByRole('dialog');
  const name = form.getByLabel('Name', { exact: true });
  // Keyboard focus follows each step and never drops to the page.
  await expect(name).toBeFocused();
  await name.fill('Morning report');
  // Escape keeps typed text, and Cancel discards it.
  await name.press('Escape');
  await expect(name).toHaveValue('Morning report');
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(newRoutine).toBeFocused();
  await newRoutine.click();
  await name.fill('Morning report');
  await form.getByLabel('Prompt', { exact: true }).fill('Check memory');
  await form.getByLabel('Local time').fill('');
  await expect(form.getByRole('alert')).toHaveText('Choose a time.');
  await form.getByLabel('Local time').fill('09:00');
  await form.getByLabel('Timezone').fill('Asia/Kolkata ');
  await expect(form.getByRole('status')).toContainText('Next run');
  await form.getByRole('button', { name: 'More runs' }).click();
  await expect(form.locator('time:visible')).toHaveCount(3);
  await form.getByRole('button', { name: 'Create routine' }).click();
  await expect(dialog.getByText('Weekdays at 09:00 · Asia/Kolkata')).toBeVisible();
  const edit = dialog.getByRole('button', { name: 'Edit', exact: true });
  await expect(edit).toBeFocused();
  await expect(edit).toHaveAccessibleDescription('Morning report');
  await dialog.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(dialog.getByText('Paused', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Resume' })).toBeFocused();
  await edit.click();
  await expect(form.getByRole('status')).toContainText('If resumed now');
  await name.fill('My unsaved edit');
  const reload = form.getByRole('button', { name: 'Reload routine' });
  const save = form.getByRole('button', { name: 'Save changes' });
  await page.route('**/routines/*', route => route.fulfill({ status: 409, json: { error: 'Editing is unavailable.' } }), { times: 1 });
  await save.click();
  await expect(form.getByText('Editing is unavailable.')).toBeVisible();
  await expect(reload).toHaveCount(0);

  const [routine] = await (await page.request.get(api + '/routines')).json();
  await expect(await page.request.put(api + '/routines/' + routine.id, {
    headers: { Origin: harness.origin }, data: {
      name: 'Saved by another editor', prompt: routine.prompt, schedule: routine.schedule, revision: routine.revision
    }
  })).toBeOK();
  // The server's conflict code controls the action even when the displayed wording changes.
  await page.route('**/routines/' + routine.id, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), error: 'Another editor saved changes.' } });
  }, { times: 1 });
  await save.click();
  await expect(form.getByText('Another editor saved changes.')).toBeVisible();
  await expect(name).toHaveValue('My unsaved edit');
  await reload.click();
  await expect(name).toHaveValue('Saved by another editor');
  await name.fill('Weekly report');
  const schedule = form.getByRole('combobox', { name: 'Schedule', exact: true });
  const day = (name: string) => form.getByRole('button', { name, exact: true });
  const time = form.getByLabel('Local time', { exact: true });
  const cron = form.getByLabel('Cron expression');
  await schedule.selectOption('weekly');
  await day('Wednesday').click();
  await day('Monday').click();
  await time.fill('16:35');
  await schedule.selectOption('cron');
  await expect(cron).toHaveValue('35 16 * * 3');
  await cron.fill('30 8 * * 1,3,5');
  await schedule.selectOption('daily');
  await schedule.selectOption('cron');
  await expect(cron).toHaveValue('30 8 * * 1,3,5');
  await cron.fill('0 9 * * 5');
  await schedule.selectOption('weekly');
  await expect(day('Friday')).toHaveAttribute('aria-pressed', 'true');
  await expect(form.getByRole('toolbar', { name: 'Days of the week' }).getByRole('button', { pressed: true })).toHaveCount(1);
  await expect(time).toHaveValue('09:00');
  // Saving keeps the pause, so the preview shows what resuming now would schedule.
  await expect(form.getByRole('status')).toContainText('If resumed now');
  await expect(form.getByRole('button', { name: 'More runs' })).toBeVisible();
  await save.click();
  await expect(dialog.getByRole('heading', { name: 'Weekly report' })).toBeVisible();
  await expect(dialog.getByText('Friday at 09:00 · Asia/Kolkata')).toBeVisible();
  await expect(edit).toBeFocused();
  await dialog.getByRole('button', { name: 'Resume' }).click();
  await expect(dialog.getByText('Paused', { exact: true })).toBeHidden();
  await expect(dialog.getByRole('button', { name: 'Pause', exact: true })).toBeFocused();
  await expect(dialog.getByText(/^Next run · /)).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  const keep = dialog.getByRole('button', { name: 'Cancel' });
  await expect(keep).toBeFocused();
  await expect(keep).toHaveAccessibleDescription('Delete this routine?');
  // Another tab can change the definition after this confirmation opens.
  await page.route('**/routines/' + routine.id + '?revision=*', async route => {
    await expect(await page.request.put(api + '/routines/' + routine.id, {
      headers: { Origin: harness.origin }, data: { name: 'Updated report', prompt: routine.prompt, schedule: routine.schedule }
    })).toBeOK();
    await route.continue();
  }, { times: 1 });
  await dialog.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(dialog.getByRole('alert')).toContainText('This routine changed');
  await expect(dialog.getByRole('heading', { name: 'Updated report' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Confirm delete' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await dialog.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(dialog.getByText('No routines in this chat.')).toBeVisible();
  await expect(newRoutine).toBeFocused();
  await dialog.getByRole('button', { name: 'Close routines' }).click();

  const composer = page.getByLabel('Message', { exact: true });
  await composer.fill('/schedule');
  await expect(page.getByRole('option', { name: /\/schedule/ })).toBeVisible();
  await composer.press('Enter');
  await expect(form).toHaveAccessibleName('Schedule message');
  await name.fill('One-off report');
  await form.getByLabel('Prompt', { exact: true }).fill('Run while closed.');
  await form.getByLabel('Timezone').fill('UTC');
  const then = new Date(Date.now() + 6000).toISOString().slice(0, -1);
  await form.getByLabel('Local date and time').fill(then);
  await expect(form.locator('time')).toHaveCount(1);
  await form.getByRole('button', { name: 'Schedule message' }).click();
  await expect(dialog.getByRole('heading', { name: 'One-off report' })).toBeVisible();
  const lastRun = async () => (await (await page.request.get(api + '/routines')).json())[0]?.lastRun;
  expect(await lastRun()).toBeNull();
  await page.goto('about:blank');
  await expect.poll(async () => (await lastRun())?.status, { timeout: 12_000 }).toBe('completed');
  await page.goto(chatUrl);
  await expect(page.getByText('Routine · One-off report', { exact: true })).toBeVisible();
  await expect(page.getByText('Local echo: Run while closed.', { exact: true })).toBeVisible();
  await composer.fill('/routines');
  await composer.press('Enter');
  await expect(dialog.getByText(/Last run.*completed/)).toBeVisible();
  const reply = page.locator('article').filter({ hasText: 'Local echo: Run while closed.' });
  await dialog.getByRole('button', { name: 'View in chat' }).click();
  await expect(reply).toBeFocused();

  // Later messages push the reply out of the newest page, so View in chat loads older history.
  for (let i = 1; i <= 13; i++) {
    await expect(await page.request.post(api + '/messages', {
      headers: { Origin: harness.origin }, data: { text: 'Follow-up ' + i, requestId: 'follow-up-' + i }
    })).toBeOK();
    await expect.poll(async () => (await (await page.request.get(api)).json()).status).toBe('idle');
  }
  await page.goto(harness.url + '/chats/' + other.id);
  await composer.fill('Unsent in the other chat');
  // View in chat opens the owning chat directly and waits for its first snapshot.
  const opening = Promise.withResolvers<Route>();
  await page.route('**/conversations/' + chat.id + '/events?delta=1', route => opening.resolve(route), { times: 1 });
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'All routines', exact: true }).click();
  const view = page.getByRole('dialog', { name: 'All routines' }).getByRole('button', { name: 'View in chat' });
  await expect(view).toHaveAccessibleDescription('One-off report');
  await view.click();
  const stream = await opening.promise;
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(composer).not.toBeFocused();
  await stream.fallback();
  await expect(reply).toBeInViewport();
  await expect(reply).toBeFocused();
  await expect(page).toHaveURL(chatUrl + '#message-' + (await lastRun()).messageId);
  await expect(composer).toHaveValue('');
  await page.goBack();
  await expect(composer).toHaveValue('Unsent in the other chat');
});

test('schedules draft text directly without losing attached files or sending the draft', async ({ page, harness, message }) => {
  const [chat] = await seedChats(page.request, harness, ['Operations']);
  await page.goto(harness.url + '/chats/' + chat.id);
  const schedule = page.getByRole('button', { name: 'Schedule message', exact: true });
  await expect(message).toBeVisible();
  await expect(schedule).toHaveCount(0);
  const draft = 'Review deployment status\nFocus on the latest rollout.';
  await message.fill(draft);
  await schedule.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Review deployment status');
  await expect(dialog.getByLabel('Local date and time')).toBeFocused();
  const prompt = dialog.getByLabel('Prompt', { exact: true });
  const save = dialog.getByRole('button', { name:'Schedule message' });
  await expect(prompt).toHaveValue(draft);
  await expect(save).toBeEnabled();
  await page.context().grantPermissions(['clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('x'.repeat(200_000)));
  await prompt.press('ControlOrMeta+v');
  await page.getByRole('button', { name:'Back to editing' }).click();
  await expect(prompt).toHaveValue(draft);
  await expect(prompt).toBeFocused();
  await prompt.fill('x'.repeat(messageLimit));
  await prompt.press('ControlOrMeta+End');
  await prompt.press('y');
  expect((await prompt.inputValue()).endsWith('y')).toBe(true);
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('1 character over');
  await prompt.fill(draft);
  await expect(save).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(message).toHaveValue(draft);
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
    name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('Private notes')
  });
  await expect(page.getByRole('button', { name: 'Remove unsent.txt' })).toBeVisible();
  await schedule.click();
  await expect(dialog.getByText(/Only the text will be scheduled/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Schedule message' }).click();
  await expect(dialog.getByRole('heading', { name: 'Review deployment status' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close routines' }).click();
  await expect(message).toHaveValue(draft);
  await expect(page.getByRole('button', { name: 'Remove unsent.txt' })).toBeVisible();
  const list = await page.request.get(harness.url + '/api/v1/conversations/' + chat.id + '/routines');
  expect(await list.json()).toMatchObject([{ prompt: draft }]);
});

test('schedules the composer draft from the quick switcher and clears it from the composer', async ({ page, harness, message }) => {
  const [chat] = await seedChats(page.request, harness, ['Key rotation']);
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('/schedule');
  await expect(page.getByRole('option', { name: /\/schedule/ })).toBeVisible();
  await message.press('Enter');
  await expect(page.getByRole('dialog').getByLabel('Name', { exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(message).toBeFocused();
  await page.keyboard.type('Remind me to rotate the keys.');
  await message.press('Control+k');
  const switcher = page.getByRole('dialog', { name: 'Quick switcher' });
  await switcher.getByRole('combobox').fill('schedule');
  await switcher.getByRole('option', { name: 'Schedule message /schedule', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Prompt', { exact: true })).toHaveValue('Remind me to rotate the keys.');
  const date = dialog.getByLabel('Local date and time');
  await date.fill('2030-01-01T09:00');
  await dialog.getByLabel('Name', { exact: true }).press('Escape');
  await expect(date).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('Rotate keys');
  await dialog.getByLabel('Prompt', { exact: true }).fill('Rotate the expired keys only.');
  await dialog.getByLabel('Timezone').fill('UTC');
  const saved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/conversations/' + chat.id + '/routines', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await expect(response).toBeOK();
    saved.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await dialog.getByRole('button', { name: 'Schedule message' }).click();
  await saved.promise;
  await dialog.getByRole('button', { name: 'Close routines' }).click();
  release.resolve();
  await expect(message).toHaveValue('');
});

test('keeps routine errors and keyboard focus beside the affected action on refresh', async ({ page, harness, message }) => {
  const [chat] = await seedChats(page.request, harness, ['Reports']);
  const routines = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), name: 'Report ' + i, revision: 1, state: 'paused', nextRunAt: null, lastRun: null,
    prompt: 'Report', schedule: { kind: 'once', localTime: '2020-06-07T09:00', timezone: 'UTC' }
  }));
  await page.route('**/conversations/' + chat.id + '/routines', route => route.fulfill({ json: routines }));
  await page.route('**/conversations/' + chat.id + '/routines/9', route => route.fulfill({
    status: 409, json: { error: 'This one-off time has passed. Edit its time to schedule it again.' }
  }));
  // Managing the chat's schedules uses its summary and is independent of the live transcript.
  await page.route('**/conversations/' + chat.id + '/events?delta=1', route => route.abort());
  await page.goto(harness.url + '/chats/' + chat.id);
  await message.fill('/routines');
  await message.press('ControlOrMeta+Enter');
  const dialog = page.getByRole('dialog');
  const row = dialog.getByRole('listitem').last();
  await row.getByRole('button', { name: 'Resume' }).click();
  await expect(row.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await row.getByRole('button', { name: 'Delete' }).press('Enter');
  await expect(row.getByRole('button', { name: 'Cancel' })).toBeFocused();
  routines[9].revision++;
  routines[9].name = 'Retitled';
  for (const state of ['hidden', 'visible']) await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await expect(row).toContainText('Retitled');
  await expect(row.getByRole('button', { name: 'Confirm delete' })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Edit' })).toBeFocused();
});

test('sidebar routines shows schedules across recent and archived chats and opens the owning chat', async ({ page, harness, isMobile }) => {
  const [first, second] = await seedChats(page.request, harness, ['Operations', 'Planning']);
  const base = harness.url + '/api/v1/conversations/';
  const headers = { Origin: harness.origin };
  for (const chat of [first, second]) {
    await expect(await page.request.post(base + chat.id + '/routines', { headers, data: {
      name: chat.title + ' report', prompt: 'Report', schedule: { kind:'cron', expression:'0 9 * * 1-5', timezone:'UTC' }
    }})).toBeOK();
  }
  await expect(await page.request.patch(base + second.id, { headers, data: { archived:true } })).toBeOK();
  await page.route('**/api/v1/routines', async route => {
    const response = await route.fetch();
    const groups = await response.json();
    for (const group of groups) {
      if (group.conversationId === first.id) Object.assign(group.routines[0], { state:'finished', nextRunAt:null });
      group.routines[0].lastRun = group.conversationId === first.id
        ? { status:'waiting', scheduledAt:Date.now(), messageId:'1.0' }
        : { status:'failed', scheduledAt:Date.now(), reason:'Prompt unavailable' };
    }
    await route.fulfill({response, json:groups});
  }, {times:1});
  await page.goto(harness.url + '/chats/new');
  if (isMobile) await page.getByRole('button', { name:'Open navigation' }).click();
  await page.getByRole('button', { name:'All routines', exact:true }).click();
  const all = page.getByRole('dialog', { name:'All routines' });
  await expect(all.getByRole('heading', {name:'Operations report'})).toBeVisible();
  await expect(all.getByRole('heading', {name:'Planning report'})).toBeVisible();
  await expect(all.getByText('Paused', {exact:true})).toBeVisible();
  await expect(all.getByText('Finished', {exact:true})).toHaveCount(0);
  await expect(all.getByText('Waiting for approval', {exact:true})).toHaveCSS('display', 'inline');
  await expect(all.getByText(/failed · Prompt unavailable/)).toBeVisible();
  await expect(all.getByRole('button', { name:'View in chat' })).toHaveCount(0);
  // A failed refresh shows its error and tries again without a click.
  let refusals = 0;
  await page.route('**/conversations/' + second.id + '/routines', route => refusals++ ? route.fallback()
    : route.fulfill({ status: 503, json: { error: 'Pipal is shutting down.' } }));
  await all.getByRole('button', { name:'Manage routines in Planning (archived)', exact:true }).click();
  await expect(page).toHaveURL(new RegExp('/chats/' + second.id));
  const scoped = page.getByRole('dialog', { name:'Routines', exact:true });
  await expect(scoped.getByRole('alert')).toContainText('Pipal is shutting down.');
  await expect(scoped.getByRole('button', {name:'Resume'})).toBeDisabled();
  await expect(scoped.getByRole('alert')).toBeHidden();
  await expect(scoped.getByRole('heading', {name:'Operations report'})).toHaveCount(0);
});

test('a newer message link supersedes a routine approval while its chat is loading', async ({page,harness,isMobile}) => {
  const [chat] = await seedChats(page.request, harness, ['Operations']);
  const routine = {
    id:'1', revision:1, name:'Verify', state:'active', nextRunAt:null, lastRun:{status:'waiting', scheduledAt:1},
    schedule:{kind:'cron', expression:'0 9 * * 1-5', timezone:'UTC'}
  };
  await page.route('**/api/v1/routines', route => route.fulfill({json:[
    {conversationId:chat.id, title:chat.title, archived:false, routines:[routine]}
  ]}));
  chat.status = 'running';
  chat.messages = [{id:'1.0', role:'user', text:'Earlier request'}];
  chat.liveTools = [{name:'bash', status:'sleeping', output:'', approval:{taskId:'22', park:1, arguments:'{}'}}];
  await streamSnapshot(page, chat);
  const release = Promise.withResolvers<void>();
  await page.route('**/conversations/' + chat.id + '/events?delta=1', async route => {
    await release.promise;
    await route.fallback();
  }, {times:1});
  await page.goto(harness.url + '/chats/new');
  if (isMobile) await page.getByRole('button', {name:'Open navigation'}).click();
  await page.getByRole('button', {name:'All routines', exact:true}).click();
  await page.getByRole('button', {name:'Open chat', exact:true}).click();
  await page.evaluate(() => new Promise<void>(resolve => {
    window.addEventListener('popstate', () => resolve(), {once:true});
    location.hash = '#message-1.0';
  }));
  await expect(page.getByRole('button', {name:'Latest message'})).toHaveCount(0);
  release.resolve();
  await expect(page.getByRole('region', {name:'Workspace approval'})).toBeVisible();
  await expect(page.locator('[id="message-1.0"]')).toBeFocused();
});

test('keeps the full approval and pairs all requested replacements, including deletions', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Edit approval']);
  const edits = [{oldText:'alpha\nbeta', newText:'alpha'}, {oldText:'<em>title</em>\u202e', newText:''}];
  const args = JSON.stringify({path:'docs/guide.md', edits}, null, 2);
  snapshot.status = 'running';
  snapshot.liveTools = [{name:'edit', status:'sleeping', output:'',
    approval:{taskId:'70', park:3, arguments:args}}];
  await openSnapshot(page, harness, snapshot);
  const card = page.getByRole('region', {name:'Workspace approval'});
  const review = card.getByRole('region', {name:'Requested replacements'});
  await expect(card.locator('pre')).toHaveText(args.replace('\u202e', '\\u202e'));
  await expect(card).toContainText('hidden or direction-changing characters');
  await expect(review).toHaveCount(0);
  await card.getByText('Review 2 replacements').press('Enter');
  await expect(review.locator('dd')).toHaveText(['alpha\nbeta','alpha','"<em>title</em>\\u202e"','""']);
  await expect(review.locator('em')).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(review).toBeFocused();
  await expect(card.getByRole('button', {name:'Deny'})).toBeEnabled();
});

test('shows requested replacements on demand alongside the actual result of successful and failed edits', async ({page,harness}) => {
  const [snapshot] = await seedChats(page.request, harness, ['Edit history']);
  const edits = [{oldText:'x'.repeat(250) + '1', newText:'x'.repeat(250) + '3'}];
  const args = JSON.stringify({path:'src/config.ts', edits});
  const calls = ['one','two'].map(id => ({id,name:'edit',arguments:args}));
  snapshot.messages = [
    {id:'1', role:'assistant', text:'', calls},
    {id:'2', role:'tool', name:'edit', callId:'one', text:'Replaced one block.'},
    {id:'3', role:'tool', name:'edit', callId:'two', text:'No match.', failed:true}
  ];
  await openSnapshot(page, harness, snapshot);
  await page.locator('.tool-group > summary').click();
  for (const [i, result] of ['Replaced one block.', 'No match.'].entries()) {
    const row = page.locator('.tool-activity').nth(i);
    const summary = row.locator(':scope > summary');
    const review = row.getByRole('region', {name:'Requested replacements'});
    await expect(row.locator('dl')).toHaveCount(0);
    await summary.press('Enter');
    await expect(row.locator(':scope > pre')).toHaveText(result);
    await expect(review.locator('dd')).toHaveText([edits[0].oldText, edits[0].newText]);
    await expect(review.locator('mark')).toHaveText(['1', '3']);
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await row.getByText('Arguments', {exact:true}).click();
    await expect(row.locator('.arguments pre')).toHaveText(args);
    await summary.press('Enter');
    await expect(row.locator('dl')).toHaveCount(0);
  }
});
