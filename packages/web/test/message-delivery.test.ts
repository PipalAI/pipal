import { afterEach, expect, it, vi } from 'vitest';
import { readAttachment } from '../src/lib/attachments';
import { Drafts } from '../src/lib/drafts';
import { createConversation, postMessage } from '../src/lib/message-delivery';

const drafts = new Drafts();
const settings = { model: 'first', thinkingLevel: null, yolo: false };
const creation = { ...settings, requestId: 'lost', title: 'Original' };
const draft = { text: 'Edited', attachments: [], creation };

afterEach(() => {
  drafts.clear();
  vi.unstubAllGlobals();
});

it('keeps both drafts if retrying a lost creation reply finds a chat with its own draft', async () => {
  drafts.set('', draft);
  drafts.set('chat', { text: 'Separate draft', attachments: [] });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ id: 'chat' }));
  vi.stubGlobal('fetch', request);
  const result = await createConversation(drafts, draft, { ...settings, model: 'second' });
  expect(result?.error).toContain('already has a draft');
  expect(request).toHaveBeenCalledOnce();
  expect(drafts.get('')).toEqual({ text: 'Edited', attachments: [] });
  expect(drafts.get('chat')?.text).toBe('Separate draft');
});

it('keeps the original creation key when updating the recovered chat fails', async () => {
  drafts.set('', draft);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ id: 'chat' }))
    .mockResolvedValueOnce(Response.json({}, { status: 400 })));
  await expect(createConversation(drafts, draft, { ...settings, model: 'second' })).rejects.toMatchObject({ status: 400 });
  expect(drafts.get('')?.creation).toEqual(creation);
  expect(drafts.has('chat')).toBe(false);
});

function send(source: Drafts, workspaceRevision?: number) {
  return postMessage(source, 'chat', source.get('chat')!, { workspaceRevision, onUploaded: vi.fn(), onEditedRetry: vi.fn() });
}

it.each([0, undefined])('requires review after a switch when retrying revision %s', async revision => {
  drafts.set('chat', { text: 'Run the tests', attachments: [] });
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ error: 'The workspace changed.' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ messageId: '1.0' }, { status: 202 }));
  vi.stubGlobal('fetch', request);
  const body = (index: number) => JSON.parse(String(request.mock.calls[index][1]?.body));
  await expect(send(drafts, revision)).rejects.toMatchObject({ status: 503 });
  expect(body(0).workspaceRevision).toBe(revision);
  await expect(send(drafts, 1)).rejects.toMatchObject({ status: 409, message: 'The workspace changed.' });
  expect(request).toHaveBeenCalledTimes(2);
  expect(body(1)).toEqual({ ...body(0), workspaceRevision: 0 });
  expect(drafts.get('chat')).toEqual({ text: 'Run the tests', attachments: [] });

  await expect(send(drafts, 1)).resolves.toEqual({ messageId: '1.0' });
  expect(body(2).workspaceRevision).toBe(1);
  expect(body(2).requestId).not.toBe(body(0).requestId);
  expect(drafts.has('chat')).toBe(false);
});

it('recovers an accepted receipt with the original workspace even after reloading a draft', async () => {
  vi.stubGlobal('sessionStorage', {
    setItem(key: string, value: string) { sessionStorage[key] = value; },
    getItem(key: string) { return sessionStorage[key]; },
    removeItem(key: string) { delete sessionStorage[key]; }
  });
  drafts.set('chat', { text: 'Run the tests', attachments: [] });
  const request = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('Lost reply'))
    .mockResolvedValueOnce(Response.json({ messageId: '2.0' }, { status: 202 }));
  vi.stubGlobal('fetch', request);
  await expect(send(drafts, 3)).rejects.toThrow('Could not reach Pipal.');
  const restored = new Drafts();
  restored.restore();
  expect(request).toHaveBeenCalledOnce();
  expect(restored.get('chat')?.attempt?.workspaceRevision).toBe(3);
  await expect(send(restored, 4)).resolves.toEqual({ messageId: '2.0' });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
  expect(restored.has('chat')).toBe(false);
});

it('stops uploading without changing files shared with a replacement draft', async () => {
  const attachments = await Promise.all(['one.pdf', 'two.pdf'].map(name => readAttachment(new File(['file'], name))));
  const original = { text: 'Original', attachments };
  drafts.set('chat', original);
  const request = vi.fn().mockResolvedValueOnce(Response.json({ id: 'first' }));
  vi.stubGlobal('fetch', request);
  const sending = postMessage(drafts, 'chat', original, { onUploaded: vi.fn(), onEditedRetry: vi.fn() });
  drafts.set('chat', { ...original, text: 'Edited' });
  await sending;
  expect(request).toHaveBeenCalledOnce();
  expect(attachments[0]).not.toHaveProperty('uploadId');
});
