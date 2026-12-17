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
