import { afterEach, expect, it, vi } from 'vitest';
import { uploadLimit } from '@pipal/core/contracts';
import { ApiError } from '../src/lib/api';
import { readAttachment } from '../src/lib/attachments';
import { Drafts } from '../src/lib/drafts';
import { createConversation, postMessage, type UploadProgress } from '../src/lib/message-delivery';

const drafts = new Drafts();
const settings = { model: 'test/first', thinkingLevel: null, yolo: false };
const creation = { ...settings, requestId: 'lost', title: 'Original' };
const draft = { text: 'Edited', attachments: [], creation };

afterEach(() => {
  drafts.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockDelivery() {
  let deadline: AbortController;
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    deadline = new AbortController();
    return deadline.signal;
  });
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  // Without a status, stall before headers. Body reads can reject with AbortError instead of the timeout reason.
  const stall = (status?: number): typeof fetch => async (url, init) => {
    const signal = init!.signal!;
    if (!String(url).endsWith('/uploads')) expect(signal).toBe(deadline.signal);
    const wait = () => new Promise<never>((_, reject) => {
      signal.onabort = () => reject(status ? new DOMException('', 'AbortError') : signal.reason);
      deadline.abort(new DOMException('', 'TimeoutError'));
    });
    if (!status) return wait();
    const response = new Response(null, { status });
    response.json = wait;
    return response;
  };
  return { request, stall, timeout };
}

it('retains the original chat and workspace after a stalled create and follow-up PATCH', async () => {
  drafts.set('', { text: 'Original', attachments: [{ kind: 'text', name: 'memo.txt', text: 'Notes' }] });
  const { request, stall, timeout } = mockDelivery();
  request.mockImplementationOnce(stall())
    .mockResolvedValueOnce(Response.json({ id: 'chat', model: settings.model, messages: [] }))
    .mockImplementationOnce(stall(200));
  const target = { ...settings, location: 'ssh' as const, project: 'app' };
  await expect(createConversation(drafts, drafts.get('')!, target, 0)).rejects.toThrow('Chat setup timed out');
  expect(request).toHaveBeenCalledOnce();
  const original = drafts.get('')!.creation;
  expect(original).toMatchObject({ ...target, requestId: expect.any(String) });
  await expect(createConversation(drafts, drafts.get('')!, { ...target, model: 'test/second' }, 0)).rejects.toThrow('Chat setup timed out');
  expect(request.mock.calls[1][1]?.body).toBe(request.mock.calls[0][1]?.body);
  expect(request.mock.calls[2][1]?.method).toBe('PATCH');
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toMatchObject({ expectedModel: settings.model, model: 'test/second' });
  expect(timeout.mock.calls).toEqual([[30_000], [30_000], [30_000]]);
  expect(drafts.get('')?.creation).toEqual(original);
  expect(drafts.has('chat')).toBe(false);
});

it.each(['text', 'workspace', 'model', 'approval', 'attachment'])('checks an edited %s before retrying an unconfirmed first send', async change => {
  drafts.set('', { text: 'Original', attachments: [] });
  const { request, stall } = mockDelivery();
  request.mockImplementationOnce(stall());
  const send = () => createConversation(drafts, drafts.get('')!, settings, 0);
  await expect(send()).rejects.toThrow('Send timed out');
  const edited = { ...drafts.get('')! };
  const next = { ...settings, project: undefined as string | undefined };
  if (change === 'text') edited.text = 'New';
  if (change === 'workspace') next.project = 'app';
  if (change === 'approval') next.yolo = true;
  if (change === 'model') next.model = 'test/second';
  if (change === 'attachment') edited.attachments = [{ kind: 'text', name: 'report.md', text: 'New' }];
  drafts.set('', edited);
  await expect(createConversation(drafts, edited, next, 0)).rejects.toThrow('Check recent chats');
  expect(request).toHaveBeenCalledOnce();
  expect(drafts.get('')).toEqual({ text: edited.text, attachments: edited.attachments });
});

it('retries a rejected first send with the original creation key and keeps the draft on an incomplete receipt', async () => {
  drafts.set('', { text: 'Read this', attachments: [] });
  const { request } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({ error: 'Busy' }, { status: 429 })).mockResolvedValueOnce(Response.json({}));
  const send = () => createConversation(drafts, drafts.get('')!, settings);
  await expect(send()).rejects.toThrow('Busy');
  expect(drafts.get('')?.attempt).toBeUndefined();
  await expect(send()).rejects.toThrow('Missing first message receipt');
  expect(request.mock.calls[1][1]?.body).toEqual(request.mock.calls[0][1]?.body);
  expect(drafts.get('')?.text).toBe('Read this');
});

it.each([400, 413, 429])('distinguishes a first rejection (%i) from a rejected retry of a lost first send', async status => {
  drafts.set('', { text: 'Original', attachments: [] });
  const { request } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({}, { status }))
    .mockRejectedValueOnce(new Error('Lost reply'))
    .mockResolvedValueOnce(Response.json({}, { status }));
  const send = () => createConversation(drafts, drafts.get('')!, settings);
  await expect(send()).rejects.toMatchObject({ status });
  expect(drafts.get('')?.attempt).toBeUndefined();
  await expect(send()).rejects.toThrow('Could not reach Pipal.');
  const attempt = drafts.get('')!.attempt;
  await expect(send()).rejects.toMatchObject({ status });
  expect(drafts.get('')!.attempt).toEqual(attempt);
  drafts.set('', { ...drafts.get('')!, text: 'Changed' });
  await expect(send()).rejects.toThrow('Check recent chats');
  expect(request).toHaveBeenCalledTimes(3);
});

it('starts over only on request after a first-send conflict', async () => {
  drafts.set('', { text: 'Original', attachments: [] });
  const { request } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({ error: 'The chat changed.' }, { status: 409 }))
    .mockImplementationOnce(async (_, init) => Response.json({ id: '3', snapshot: { id: 'new' },
      requestId: JSON.parse(String(init?.body)).requestId, messageId: '3.0' }));
  const send = () => createConversation(drafts, drafts.get('')!, settings);
  await expect(send()).rejects.toThrow('send again to start a new chat');
  expect(request).toHaveBeenCalledOnce();
  expect(drafts.get('')).toEqual({ text: 'Original', attachments: [] });
  await expect(send()).resolves.toMatchObject({ snapshot: { id: 'new' } });
  const bodies = request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(bodies[0].requestId).not.toBe(bodies[1].requestId);
  expect(drafts.has('')).toBe(false);
});

it('keeps both drafts if retrying a lost creation reply finds a chat with its own draft', async () => {
  drafts.set('', draft);
  drafts.set('chat', { text: 'Separate draft', attachments: [] });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ id: 'chat', model: settings.model, messages: [] }));
  vi.stubGlobal('fetch', request);
  const result = await createConversation(drafts, draft, { ...settings, model: 'test/second' });
  expect(result?.error).toContain('already has a draft');
  expect(request).toHaveBeenCalledOnce();
  expect(drafts.get('')).toEqual({ text: 'Edited', attachments: [] });
  expect(drafts.get('chat')?.text).toBe('Separate draft');
});

it('never switches a recovered chat to another provider automatically', async () => {
  drafts.set('', draft);
  const { request } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({ id: 'chat', model: settings.model, messages: [] }));
  const result = await createConversation(drafts, draft, { ...settings, model: 'other/first' });
  expect(result?.error).toContain('different provider');
  expect(request).toHaveBeenCalledOnce();
  expect(drafts.get('')?.text).toBe('Edited');
  expect(drafts.get('')?.creation).toBeUndefined();
});

it('keeps the original creation key when updating the recovered chat fails', async () => {
  drafts.set('', draft);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ id: 'chat', model: settings.model, messages: [] }))
    .mockResolvedValueOnce(Response.json({}, { status: 400 })));
  await expect(createConversation(drafts, draft, { ...settings, model: 'test/second' })).rejects.toMatchObject({ status: 400 });
  expect(drafts.get('')?.creation).toEqual(creation);
  expect(drafts.has('chat')).toBe(false);
});

function send(source: Drafts, workspaceRevision?: number, expectedModel = 'first/model') {
  return postMessage(source, 'chat', source.get('chat')!, { expectedModel, workspaceRevision, onUpload: vi.fn(), onEditedRetry: vi.fn() });
}

function accepted(messageId?: string): typeof fetch {
  return async (_, init) => Response.json({ id: '1', requestId: JSON.parse(String(init?.body)).requestId, messageId }, { status: 202 });
}

it('retains the draft and request key until the server acknowledges this message', async () => {
  drafts.set('chat', { text: 'Follow up', attachments: [] });
  const { request } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ id: '1', requestId: 'another-send' }))
    .mockImplementationOnce(accepted('invalid'))
    .mockImplementationOnce(accepted());
  for (let i = 0; i < 3; i++) {
    await expect(send(drafts)).rejects.toThrow('Check this chat before retrying');
    expect(drafts.get('chat')?.text).toBe('Follow up');
  }
  // A queued submission may have no transcript entry yet.
  await expect(send(drafts)).resolves.toMatchObject({ id: '1' });
  expect(new Set(request.mock.calls.map(([, init]) => init?.body)).size).toBe(1);
  expect(drafts.has('chat')).toBe(false);
});

it.each([0, undefined])('requires review after a switch when retrying revision %s', async revision => {
  drafts.set('chat', { text: 'Run the tests', attachments: [] });
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ error: 'The workspace changed.', code: 'workspace_revision_conflict' }, { status: 409 }))
    .mockImplementationOnce(accepted('1.0'));
  vi.stubGlobal('fetch', request);
  const body = (index: number) => JSON.parse(String(request.mock.calls[index][1]?.body));
  await expect(send(drafts, revision)).rejects.toMatchObject({ status: 503 });
  expect(body(0).workspaceRevision).toBe(revision);
  await expect(send(drafts, 1)).rejects.toMatchObject({ status: 409, message: 'The workspace changed.' });
  expect(request).toHaveBeenCalledTimes(2);
  expect(body(1)).toEqual({ ...body(0), workspaceRevision: 0 });
  expect(drafts.get('chat')).toEqual({ text: 'Run the tests', attachments: [] });

  await expect(send(drafts, 1)).resolves.toMatchObject({ messageId: '1.0' });
  expect(body(2).workspaceRevision).toBe(1);
  expect(body(2).requestId).not.toBe(body(0).requestId);
  expect(drafts.has('chat')).toBe(false);
});

function mockStorage() {
  vi.stubGlobal('sessionStorage', {
    setItem(key: string, value: string) { sessionStorage[key] = value; },
    getItem(key: string) { return sessionStorage[key]; },
    removeItem(key: string) { delete sessionStorage[key]; }
  });
}

it('recovers an accepted receipt with the original model and workspace after reloading a draft', async () => {
  mockStorage();
  drafts.set('chat', { text: 'Run the tests', attachments: [] });
  const request = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('Lost reply'))
    .mockImplementationOnce(accepted('2.0'));
  vi.stubGlobal('fetch', request);
  await expect(send(drafts, 3)).rejects.toThrow('Could not reach Pipal.');
  drafts.set('chat', { ...drafts.get('chat')!, settings: { model: 'other/model', thinkingLevel: null } });
  const restored = new Drafts();
  restored.restore();
  expect(request).toHaveBeenCalledOnce();
  expect(restored.get('chat')?.attempt?.workspaceRevision).toBe(3);
  expect(restored.get('chat')?.attempt?.expectedModel).toBe('first/model');
  await expect(send(restored, 4, 'other/model')).resolves.toMatchObject({ messageId: '2.0' });
  expect(request).toHaveBeenCalledTimes(2);
  const [url, init] = request.mock.calls[0];
  expect(request.mock.calls[1]).toEqual([url, { ...init, signal: expect.any(AbortSignal) }]);
  expect(request.mock.calls[1][1]?.signal).not.toBe(init?.signal);
  expect(restored.has('chat')).toBe(false);
});

it('reuses acknowledged uploads and the original admission after their replies stall', async () => {
  const ids = ['one', 'two', 'three', 'four'];
  const files = ids.map(id => new File(['pdf'], id + '.pdf'));
  vi.spyOn(files[1], 'size', 'get').mockReturnValue(uploadLimit);
  const attachments = await Promise.all(files.map(readAttachment));
  drafts.set('chat', { text: 'Read these', attachments });
  const { request, stall, timeout } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({ id: 'one' })).mockImplementationOnce(stall(201));
  const sending = send(drafts, 3);
  expect(request).toHaveBeenCalledOnce(); // A full-size upload needs the uplink to itself.
  await expect(sending).rejects.toThrow('Uploading two.pdf timed out');
  expect(request).toHaveBeenCalledTimes(2);
  expect(timeout.mock.calls[1][0]).toBeGreaterThan(180_000);
  expect(attachments[0]).toMatchObject({ uploadId: 'one' });
  expect(attachments[1]).not.toHaveProperty('uploadId');

  for (const id of ids.slice(1)) request.mockResolvedValueOnce(Response.json({ id }));
  request.mockImplementationOnce(stall(202));
  await expect(send(drafts, 3)).rejects.toThrow('Check this chat before retrying');
  expect(request).toHaveBeenCalledTimes(6);
  expect(request.mock.calls[2][1]?.body).toBe(files[1]);
  expect(timeout.mock.lastCall![0]).toBeGreaterThan(80_000);
  const body = request.mock.lastCall![1]?.body;
  expect(JSON.parse(String(body))).toMatchObject({ attachments: ids, workspaceRevision: 3 });

  request.mockImplementationOnce(accepted('1.0'));
  await expect(send(drafts, 4)).resolves.toMatchObject({ messageId: '1.0' });
  expect(request.mock.lastCall![1]?.body).toBe(body);
  expect(drafts.has('chat')).toBe(false);
});

it.each(['new', 'existing'])('retries a rejected scan on the confirmed model after reload (%s chat)', async chat => {
  mockStorage();
  const { request } = mockDelivery();
  const pdf = await readAttachment(new File(['pdf'], 'scan.pdf'));
  const id = chat === 'new' ? '' : 'chat';
  drafts.set(id, { text: 'Read this', attachments: [pdf], settings });
  if (!id) {
    request.mockResolvedValueOnce(Response.json({ id: 'chat', model: settings.model, messages: [] }));
    await createConversation(drafts, drafts.get('')!, settings, 0);
  }
  const uploadId = crypto.randomUUID();
  request.mockResolvedValueOnce(Response.json({ id: uploadId }))
    .mockResolvedValueOnce(Response.json({ error: 'No selectable text' }, { status: 400 }))
    .mockImplementationOnce(accepted('1.0'));
  await expect(send(drafts, 0, settings.model)).rejects.toThrow('No selectable text');
  const first = JSON.parse(String(request.mock.lastCall![1]?.body));
  expect(first).toMatchObject({ attachments: [uploadId], expectedModel: settings.model, workspaceRevision: 0 });

  const model = 'test/vision';
  drafts.set('chat', { ...drafts.get('chat')!, settings: { model, thinkingLevel: null } });
  const restored = new Drafts();
  restored.restore();
  await expect(send(restored, 0, model)).resolves.toMatchObject({ messageId: '1.0' });
  expect(JSON.parse(String(request.mock.lastCall![1]?.body))).toEqual({ ...first, expectedModel: model });
  expect(request.mock.calls.filter(([url]) => String(url).endsWith('/uploads'))).toHaveLength(1);
  expect(restored.has('chat')).toBe(false);
});

it('saves a late acknowledgement after its peer fails and retries in selection order', async () => {
  mockStorage();
  const files = ['one.pdf', 'note.txt', 'two.pdf', 'three.pdf'].map(name => new File(['file'], name));
  for (const file of [files[0], files[2]]) vi.spyOn(file, 'size', 'get').mockReturnValue(512 * 1024);
  drafts.set('chat', { text: 'Read these', attachments: await Promise.all(files.map(readAttachment)) });
  const { request, timeout } = mockDelivery();
  const late = Promise.withResolvers<Response>();
  request.mockResolvedValueOnce(Response.json({ error: 'Busy' }, { status: 429 })).mockReturnValueOnce(late.promise);
  const sending = send(drafts);
  expect(request).toHaveBeenCalledTimes(2);
  expect(timeout.mock.calls).toEqual([[56_000], [56_000]]); // A shared 40 KiB/s uplink.
  setTimeout(() => late.resolve(Response.json({ id: 'two' })), 0);
  await expect(sending).rejects.toThrow('Busy');
  expect(request).toHaveBeenCalledTimes(2);
  const restored = new Drafts();
  restored.restore();
  expect(restored.get('chat')?.attachments[2]).toMatchObject({ uploadId: 'two' });

  request.mockResolvedValueOnce(Response.json({ id: 'one' })).mockResolvedValueOnce(Response.json({ id: 'three' }))
    .mockImplementationOnce(accepted('1.0'));
  await expect(send(drafts)).resolves.toMatchObject({ messageId: '1.0' });
  expect(request.mock.calls[2][1]?.body).toBe(files[0]);
  expect(request.mock.calls[3][1]?.body).toBe(files[3]);
  expect(JSON.parse(String(request.mock.lastCall![1]?.body)).attachments).toEqual([
    'one', { name: 'note.txt', text: 'file' }, 'two', 'three'
  ]);
});

it.each(['pending', 'rejected'])('reports an expired session immediately when the other upload is %s', async peer => {
  const files = ['one.pdf', 'two.pdf'].map(name => new File(['file'], name));
  drafts.set('chat', { text: 'Read these', attachments: await Promise.all(files.map(readAttachment)) });
  const { request } = mockDelivery();
  if (peer === 'pending') request.mockReturnValueOnce(new Promise<Response>(() => {}));
  else request.mockResolvedValueOnce(Response.json({ error: 'Bad file' }, { status: 400 }));
  request.mockResolvedValueOnce(Response.json({ error: 'Sign in' }, { status: 401 }));
  await expect(send(drafts)).rejects.toMatchObject({ status: 401 });
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
});

it.each(['aborted', 'completed'])('stops a cancelled send and preserves acknowledged files (last upload %s)', async outcome => {
  mockStorage();
  const files = ['one.pdf', 'note.txt', 'two.pdf'].map(name => new File(['file'], name));
  const original = { text: 'Read both', attachments: await Promise.all(files.map(readAttachment)) };
  drafts.set('chat', original);
  const acknowledged = Promise.withResolvers<void>();
  const onUpload = vi.fn((progress?: UploadProgress) => {
    if (progress?.completed === 1) acknowledged.resolve();
  });
  const submit = () => postMessage(drafts, 'chat', drafts.get('chat')!, { expectedModel: settings.model, onUpload, onEditedRetry: vi.fn() });
  const { request } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({ id: 'one' })).mockImplementationOnce(async (_, init) => {
    const signal = init!.signal!;
    return new Promise<Response>((resolve, reject) => {
      signal.onabort = () => outcome === 'completed' ? resolve(Response.json({ id: 'two' })) : reject(signal.reason);
    });
  });
  const sending = submit();
  await acknowledged.promise;
  const signal = request.mock.calls[1][1]!.signal!;
  expect(onUpload.mock.calls).toMatchObject([[{ completed: 0, total: 2 }], [{ completed: 1, total: 2 }]]);
  onUpload.mock.calls[1][0]!.cancel();
  expect(signal.aborted).toBe(true);
  await expect(sending).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  expect(drafts.get('chat')).toBe(original);
  expect(drafts.get('chat')?.attempt).toBeUndefined();
  const restored = new Drafts();
  restored.restore();
  expect(restored.get('chat')?.attachments).toMatchObject([{ uploadId: 'one' }, { kind: 'missing' },
    outcome === 'completed' ? { uploadId: 'two' } : { kind: 'missing' }]);

  onUpload.mockClear();
  if (outcome === 'aborted') request.mockResolvedValueOnce(Response.json({ id: 'two' }));
  request.mockImplementationOnce(accepted('1.0'));
  await expect(submit()).resolves.toMatchObject({ messageId: '1.0' });
  if (outcome === 'aborted') {
    expect(onUpload.mock.calls[0][0]).toMatchObject({ completed: 0, total: 1 });
    expect(request.mock.calls[2][1]?.body).toBe(files[2]);
  }
  expect(JSON.parse(String(request.mock.lastCall![1]?.body))).toMatchObject({
    text: 'Read both', attachments: ['one', { name: 'note.txt', text: 'file' }, 'two']
  });
});

it('disarms the upload cancel action before model admission', async () => {
  const file = await readAttachment(new File(['pdf'], 'report.pdf'));
  drafts.set('chat', { text: 'Read', attachments: [file] });
  const onUpload = vi.fn<(progress?: UploadProgress) => void>();
  const { request } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({ id: 'one' })).mockImplementationOnce(async (_, init) => {
    expect(onUpload.mock.lastCall![0]).toBeUndefined();
    onUpload.mock.calls[0][0]!.cancel();
    expect(request.mock.calls[0][1]!.signal!.aborted).toBe(false);
    expect(init!.signal!.aborted).toBe(false);
    return Response.json({ error: 'Busy' }, { status: 429 });
  });
  await expect(postMessage(drafts, 'chat', drafts.get('chat')!, {
    expectedModel: settings.model, onUpload, onEditedRetry: vi.fn()
  })).rejects.toThrow('Busy');
});

it.each([400, 404, 413, 429])('remembers the target of a rejected send (%i) without reporting uncertain delivery', async status => {
  mockStorage();
  const pdf = { kind: 'upload' as const, name: 'scan.pdf', mimeType: 'application/pdf', size: 42, uploadId: crypto.randomUUID() };
  drafts.set('chat', { text: 'Read this', attachments: [pdf], settings: { model: 'first/model', thinkingLevel: null } });
  const { request } = mockDelivery();
  request.mockResolvedValueOnce(Response.json({}, { status }))
    .mockRejectedValueOnce(new Error('Lost reply'))
    .mockResolvedValueOnce(Response.json({}, { status }));
  await expect(send(drafts, 3)).rejects.toMatchObject({ status });
  const restored = new Drafts();
  restored.restore();
  expect(restored.get('chat')).toMatchObject({ text: 'Read this', attachments: [pdf], attempt: { rejected: true, workspaceRevision: 3 } });
  await expect(send(restored, 4, 'other/model')).rejects.toThrow('Could not reach Pipal.');
  const attempt = restored.get('chat')!.attempt!;
  expect(attempt.rejected).toBeUndefined();
  expect(JSON.parse(String(request.mock.lastCall![1]?.body))).toMatchObject({ workspaceRevision: 3, expectedModel: 'first/model' });
  await expect(send(restored, 4)).rejects.toMatchObject({ status });
  expect(restored.get('chat')!.attempt).toBe(attempt);
});

it('can replay the original message after a rejected edit and a temporary conflict', async () => {
  drafts.set('chat', { text: 'Original', attachments: [] });
  const { request } = mockDelivery();
  request.mockRejectedValueOnce(new Error('Lost reply'))
    .mockResolvedValueOnce(Response.json({}, { status: 413 }))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }))
    .mockImplementationOnce(accepted('1.0'));
  await expect(send(drafts)).rejects.toThrow('Could not reach Pipal.');
  drafts.set('chat', { ...drafts.get('chat')!, text: 'Edited' });
  await expect(send(drafts)).rejects.toMatchObject({ status: 413 });
  expect(drafts.get('chat')?.text).toBe('Edited');
  drafts.set('chat', { ...drafts.get('chat')!, text: 'Original' });
  await expect(send(drafts)).rejects.toMatchObject({ status: 409 });
  await send(drafts);
  expect(request.mock.lastCall![1]?.body).toBe(request.mock.calls[0][1]?.body);
});

it('releases a lost steering request only when the conflict is final', async () => {
  drafts.set('chat', { text: 'Add detail', attachments: [] });
  const { request } = mockDelivery();
  request.mockRejectedValueOnce(new Error('Lost reply'))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ code: 'submission_conflict' }, { status: 409 }));
  const steer = () => postMessage(drafts, 'chat', drafts.get('chat')!, {
    expectedModel: 'first/model', steerId: '42', onUpload: vi.fn(), onEditedRetry: vi.fn()
  });
  await expect(steer()).rejects.toThrow('Could not reach Pipal.');
  const attempt = drafts.get('chat')!.attempt;
  await expect(steer()).rejects.toMatchObject({ status: 409 });
  expect(drafts.get('chat')?.attempt).toBe(attempt);
  await expect(steer()).rejects.toMatchObject({ status: 409 });
  expect(drafts.get('chat')?.attempt).toBeUndefined();
});

it.each([401, 409])('preserves HTTP %i when the error body stalls', async status => {
  drafts.set('chat', { text: 'Hello', attachments: [] });
  const { request, stall, timeout } = mockDelivery();
  request.mockImplementationOnce(stall(status));
  const result = send(drafts, 3);
  await expect(result).rejects.toBeInstanceOf(ApiError);
  await expect(result).rejects.toMatchObject({ status });
  expect(timeout.mock.calls).toEqual([[30_000]]);
  expect(!!drafts.get('chat')?.attempt).toBe(status !== 409);
});

it('stops uploading without changing files shared with a replacement draft', async () => {
  const attachments = await Promise.all(['one.pdf', 'two.pdf', 'three.pdf'].map(name => readAttachment(new File(['file'], name))));
  const original = { text: 'Original', attachments };
  drafts.set('chat', original);
  const request = vi.fn().mockResolvedValueOnce(Response.json({ id: 'first' })).mockResolvedValueOnce(Response.json({ id: 'second' }));
  vi.stubGlobal('fetch', request);
  const sending = postMessage(drafts, 'chat', original, { expectedModel: 'first/model', onUpload: vi.fn(), onEditedRetry: vi.fn() });
  drafts.set('chat', { ...original, text: 'Edited' });
  await sending;
  expect(request).toHaveBeenCalledTimes(2);
  for (const file of attachments) expect(file).not.toHaveProperty('uploadId');
});
