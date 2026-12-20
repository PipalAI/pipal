import { expect, type Page } from '@playwright/test';
import { openWorkspace } from './actions.ts';
import { test, type Harness } from './harness.ts';

async function openNote(page: Page, harness: Harness) {
  await openWorkspace(page, harness);
  const opener = page.getByRole('button', { name: 'Notes', exact: true });
  await expect(opener).toBeVisible();
  const endpoint = harness.url + '/api/v1/extensions/shade/notes';
  const headers = { Origin: harness.origin };
  const created = await page.request.post(endpoint, { headers, data: { body: 'Original' } });
  await expect(created).toBeOK();
  const url = endpoint + '/' + (await created.json()).id;
  await opener.click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  await notes.getByRole('option', { name: /Original/ }).click();
  const editor = notes.getByRole('textbox', { name: 'Note', exact: true });
  await expect(editor).toHaveValue('Original');
  return {
    notes, editor, url,
    saved: notes.getByText('Saved', { exact: true }),
    read: async () => (await page.request.get(url)).json(),
    editElsewhere: async (data: object) => expect(await page.request.patch(url, { headers, data })).toBeOK()
  };
}

test('Notes saves independent pin and text edits in either order, including typing during a save', async ({ page, harness }) => {
  const { notes, editor, url, saved, read, editElsewhere } = await openNote(page, harness);
  await editElsewhere({ version: 1, pinned: true });
  await page.route(url, async route => {
    const response = await route.fetch();
    await editor.fill('Still typing');
    await route.fulfill({ response });
  }, { times: 1 });
  await editor.fill('Typing');
  await expect(saved).toBeVisible();
  await expect(editor).toHaveValue('Still typing');
  expect(await read()).toMatchObject({ version: 3, body: 'Still typing', pinned: true });

  await editElsewhere({ version: 3, body: 'Other window' });
  await notes.getByRole('button', { name: 'Unpin note' }).click();
  await expect(saved).toBeVisible();
  await expect(editor).toHaveValue('Other window');
  expect(await read()).toMatchObject({ version: 5, body: 'Other window', pinned: false });
});

test('Notes asks before replacing different text and preserves a remote pin', async ({ page, harness }) => {
  const { notes, editor, saved, read, editElsewhere } = await openNote(page, harness);
  await editElsewhere({ version: 1, body: 'Theirs', pinned: true });
  await editor.fill('Mine');
  await expect(notes.getByRole('alert')).toContainText('newer edits');
  await expect(editor).toHaveValue('Mine');
  expect(await read()).toMatchObject({ version: 2, body: 'Theirs', pinned: true });
  await notes.getByRole('button', { name: 'Keep mine' }).click();
  await expect(saved).toBeVisible();
  expect(await read()).toMatchObject({ version: 3, body: 'Mine', pinned: true });

  await editElsewhere({ version: 3, body: 'Newer' });
  await editor.fill('Another edit');
  await notes.getByRole('button', { name: 'Load theirs' }).click();
  await expect(editor).toHaveValue('Newer');
  await expect(saved).toBeVisible();
  expect(await read()).toMatchObject({ version: 4, body: 'Newer', pinned: true });
});

test('Notes recognizes a lost save response even after another window pins the note', async ({ page, harness }) => {
  const { notes, editor, url, saved, read, editElsewhere } = await openNote(page, harness);
  await page.route(url, async route => {
    await route.fetch();
    await editElsewhere({ version: 2, pinned: true });
    await route.abort();
  }, { times: 1 });
  await editor.fill('Saved once');
  await expect(notes.getByRole('alert')).toContainText('Could not reach Pipal');
  await expect(saved).toBeVisible();
  await expect(notes.getByRole('button', { name: 'Unpin note' })).toBeVisible();
  expect(await read()).toMatchObject({ version: 3, body: 'Saved once', pinned: true });
});

test('deleting during a stale pin save protects unseen text and still allows undo', async ({ page, harness }) => {
  const { notes, editor, url, read, editElsewhere } = await openNote(page, harness);
  const remove = notes.getByRole('button', { name: 'Delete', exact: true });
  await editElsewhere({ version: 1, body: 'Unseen edit' });
  await page.route(url, async route => {
    const response = await route.fetch();
    await remove.click();
    await route.fulfill({ response });
  }, { times: 1 });
  await notes.getByRole('button', { name: 'Pin note' }).click();
  await expect(notes.getByRole('alert')).toContainText('newer edits');
  expect(await read()).toMatchObject({ version: 2, body: 'Unseen edit' });
  await notes.getByRole('button', { name: 'Load theirs' }).click();
  await expect(editor).toHaveValue('Unseen edit');
  await remove.click();
  await notes.getByRole('button', { name: 'Undo delete' }).click();
  await expect(notes.getByRole('option', { name: /Unseen edit/ })).toBeVisible();
  expect(await read()).toMatchObject({ version: 3, body: 'Unseen edit', pinned: false });
});
