import type { AttachmentInput, ConversationSnapshot, QuestionReply } from '@pipal/core/contracts';
import { api, ApiError } from './api';
import { uploadAttachment, type Draft, type DraftSettings } from './attachments';
import { browserTimezone } from './dates';
import { draftTitle, messageDigest, type Drafts } from './drafts';

const sendTimeout = 30_000;
const setupTimeoutMessage = 'Chat setup timed out. Try sending again.';

type Receipt = { id: string; requestId: string; messageId?: string };

function confirmed(receipt: Receipt, requestId: string) {
  return receipt?.requestId === requestId && typeof receipt.id === 'string' && receipt.id.length > 0
    && (receipt.messageId === undefined || typeof receipt.messageId === 'string' && /^[1-9]\d*\.\d+$/.test(receipt.messageId));
}

async function sendRequest<T>(ms: number, timeoutMessage: string, request: (signal: AbortSignal) => Promise<T>) {
  const signal = AbortSignal.timeout(ms);
  try { return await request(signal); }
  catch (cause) {
    // An error status is definitive even if its response body timed out.
    if (!signal.aborted || cause instanceof ApiError) throw cause;
    throw new Error(timeoutMessage, { cause });
  }
}

export async function postAnswer(chat: ConversationSnapshot, reply: QuestionReply) {
  const receipt = await sendRequest(sendTimeout, 'Answer timed out. Check this chat before retrying.',
    signal => api<Receipt>('conversations/' + chat.id + '/answers', 'POST', {
      ...reply, expectedModel: chat.model, workspaceRevision: chat.workspaceRevision ?? 0, timezone: browserTimezone()
    }, signal));
  if (!confirmed(receipt, 'question:' + reply.questionId) || !receipt.messageId?.endsWith('.0')
      || !Number.isSafeInteger(Number(receipt.messageId)) || Number(receipt.messageId) <= Number(reply.questionId)) {
    throw new Error('Answer not confirmed. Check the chat before retrying.');
  }
  return receipt.messageId;
}

// A retry can collide with a temporary change while the original is still in flight.
function needsNewRequest(error: ApiError, retry: boolean) {
  return error.status === 409 && (!retry || error.code === 'workspace_revision_conflict' || error.code === 'submission_conflict');
}

// A lost create reply must be retried with the original payload. A different
// workspace needs a new request because its binding must be set at creation.
export async function createConversation(drafts: Drafts, draft: Draft, settings: DraftSettings & { yolo: boolean },
  workspaceRevision?: number) {
  if (drafts.get('') !== draft) return;
  const text = draft.text.trim();
  const title = draftTitle(text || draft.attachments[0].name);
  const attempt = draft.creation;
  const sameBinding = attempt && attempt.project === settings.project && attempt.location === settings.location;
  const creation = sameBinding ? attempt : { ...settings, title, autoTitle: true, requestId: crypto.randomUUID() };
  const changed = creation.model !== settings.model || creation.thinkingLevel !== settings.thinkingLevel
    || !!creation.yolo !== settings.yolo;
  // Text-only first sends can start generation on the create round trip. Save the
  // same key, digest and timezone before dispatch so a lost response is replayable.
  const direct = !draft.attachments.length && !changed && creation.yolo !== undefined;
  const digest = direct ? await messageDigest({ text }) : undefined;
  if (drafts.get('') !== draft) return;
  const reset = () => drafts.set('', { ...draft, creation: undefined, attempt: undefined });
  if (draft.attempt && (!sameBinding || draft.attempt.digest !== digest)) {
    // Even an empty recovered snapshot can race the original admission.
    reset();
    throw new Error('The original message may have been sent. Check recent chats or send again to start a new chat.');
  }
  const first = digest ? draft.attempt ?? { digest, requestId: creation.requestId, timezone: browserTimezone() } : undefined;
  const pending = { ...draft, creation, attempt: first };
  drafts.set('', pending);
  function conflictWith(chat: ConversationSnapshot) {
    if (chat.workspaceRevision) return 'changed workspaces';
    if (drafts.has(chat.id)) return 'already has a draft';
    if (chat.messages.length) return 'has messages';
    if (chat.model.split('/', 1)[0] !== settings.model.split('/', 1)[0]) return 'uses a different provider';
    if (chat.model !== creation.model && chat.model !== settings.model) return 'changed models';
  }
  let snapshot: ConversationSnapshot | undefined;
  try {
    if (first) {
      const receipt = await sendRequest(sendTimeout, 'Send timed out. Check your chats before retrying.', signal =>
        api<Receipt & { snapshot: ConversationSnapshot }>('conversations', 'POST',
          { ...creation, firstMessage: { text, timezone: first.timezone, allowQuestions: true } }, signal));
      if (drafts.get('') !== pending) return;
      if (!confirmed(receipt, creation.requestId) || !receipt.snapshot?.id) throw new Error('Missing first message receipt.');
      drafts.delete('');
      return { snapshot: receipt.snapshot, receipt };
    }
    snapshot = await sendRequest(sendTimeout, setupTimeoutMessage, signal =>
      api<ConversationSnapshot>('conversations', 'POST', creation, signal));
    if (drafts.get('') !== pending) return;
    // Apply any model or approval changes made before retrying to the recovered chat.
    if ((changed || snapshot.yolo && !settings.yolo) && !conflictWith(snapshot)) {
      const patch = changed ? { model: settings.model, expectedModel: snapshot.model, thinkingLevel: settings.thinkingLevel, yolo: settings.yolo }
        : { yolo: false };
      const path = 'conversations/' + snapshot.id;
      snapshot = await sendRequest(sendTimeout, setupTimeoutMessage, signal =>
        api<ConversationSnapshot>(path, 'PATCH', { ...patch, workspaceRevision }, signal));
      if (drafts.get('') !== pending) return;
    }
  } catch (error) {
    if (drafts.get('') !== pending) return;
    // A failed PATCH still needs the original creation key to recover the same chat.
    if (!snapshot && error instanceof ApiError) {
      if (needsNewRequest(error, !!draft.attempt)) {
        reset();
        throw new ApiError(409, error.message + ' Check recent chats or send again to start a new chat.', error.code);
      }
      if (!draft.attempt) {
        if (error.status === 400) reset();
        else if (error.status === 413 || error.status === 404) drafts.set('', draft);
        else if (first && error.status === 429) drafts.set('', { ...pending, attempt: undefined });
      }
    }
    throw error;
  }
  const conflict = conflictWith(snapshot);
  if (conflict) {
    reset();
    return { snapshot, error: `The original chat ${conflict}. Review it in the sidebar or send again to start a new chat.` };
  }
  const moved = { text: draft.text, attachments: draft.attachments, settings };
  drafts.set(snapshot.id, moved);
  drafts.delete('');
  return { snapshot, draft: moved };
}

export type UploadProgress = { completed: number; total: number; cancel: () => void };

type OnUpload = (progress?: UploadProgress) => void;

async function prepareFiles(drafts: Drafts, id: string, draft: Draft, onUpload: OnUpload) {
  const missing = draft.attachments.find(file => file.kind === 'missing');
  if (missing) throw new Error('Reattach ' + missing.name + ' before sending.');
  const uploads = draft.attachments.filter(file => file.kind === 'upload');
  const queue = uploads.filter(file => !file.uploadId);
  if (queue.length) {
    const transfer = new AbortController();
    const stop = transfer.signal;
    const total = queue.length;
    let completed = 0;
    const cancel = () => { if (completed < total) transfer.abort(); };
    onUpload({ completed, total, cancel });
    if (stop.aborted) return;
    while (queue.length) {
      // Only small files share an uplink. Budget time for both at 40 KiB/s.
      const [first, second] = queue;
      const pair = second && first.size + second.size <= 1024 * 1024;
      const batch = queue.splice(0, pair ? 2 : 1);
      const bytes = first.size + (pair ? second.size : 0);
      const transferMs = Math.ceil(bytes / (40 * 1024)) * 1000;
      // Keep a late acknowledgement even when the other upload failed or the user cancelled.
      let failure: unknown;
      await Promise.all(batch.map(async item => {
        let uploadId: string;
        try {
          uploadId = await sendRequest(sendTimeout + transferMs, `Uploading ${item.name} timed out. Try sending again.`,
            signal => uploadAttachment(item, AbortSignal.any([signal, stop])));
        } catch (error) {
          // An expired session must lock immediately, even when the other file is still in flight.
          if (error instanceof ApiError && error.status === 401) {
            transfer.abort();
            throw error;
          }
          failure ??= error;
          return;
        }
        if (drafts.get(id) !== draft) return;
        item.uploadId = uploadId;
        drafts.set(id, draft);
        completed++;
        if (!stop.aborted && completed < total) onUpload({ completed, total, cancel });
      }));
      if (stop.aborted || drafts.get(id) !== draft) return;
      if (failure) throw failure;
    }
    onUpload();
  }
  const attachments: AttachmentInput[] = draft.attachments.map(item => {
    if (item.kind === 'text') return { name: item.name, text: item.text };
    if (item.kind === 'upload' && item.uploadId) return item.uploadId;
    throw new Error('Upload of ' + item.name + ' was not confirmed. Try sending again.');
  });
  return { attachments, count: uploads.length };
}

export async function postMessage(drafts: Drafts, id: string, draft: Draft, options: {
  expectedModel: string; workspaceRevision?: number; steerId?: string;
  onUpload: OnUpload; onEditedRetry: () => void;
}) {
  const { expectedModel, workspaceRevision, steerId } = options;
  let pending = draft;
  try {
    const files = draft.attachments.length ? await prepareFiles(drafts, id, draft, options.onUpload) : undefined;
    if (draft.attachments.length && !files) return;
    const message = { text: draft.text.trim(), ...(files && { attachments: files.attachments }) };
    const digest = await messageDigest(message);
    if (drafts.get(id) !== draft) return;
    // Keep the original target and timezone for an unconfirmed send, even after a reload.
    let attempt = draft.attempt?.digest === digest ? draft.attempt
      : { digest, requestId: crypto.randomUUID(), expectedModel, workspaceRevision, timezone: browserTimezone(), steerId };
    attempt.expectedModel ??= expectedModel;
    if (attempt.rejected) {
      attempt = { ...attempt, rejected: undefined, timezone: browserTimezone() };
      // Only a model confirmed for this draft can replace the rejected one. Keep the workspace and steer pinned.
      if (draft.settings?.model === expectedModel) attempt.expectedModel = expectedModel;
    }
    if (draft.attempt && draft.attempt !== attempt && !attempt.steerId) options.onEditedRetry();
    pending = { ...draft, attempt };
    drafts.set(id, pending);
    // Without a known revision, admit a fresh managed send only before the first switch.
    const revision = attempt.workspaceRevision ?? (workspaceRevision === undefined ? undefined : 0);
    const body = { ...message, allowQuestions: true, expectedModel: attempt.expectedModel, workspaceRevision: revision,
      requestId: attempt.requestId, timezone: attempt.timezone, steerId: attempt.steerId };
    // Admission can process four PDFs sequentially, up to 20 seconds each.
    const receipt = await sendRequest(sendTimeout + (files?.count ?? 0) * 20_000, 'Send timed out. Check this chat before retrying.',
      signal => api<Receipt>('conversations/' + id + '/messages', 'POST', body, signal));
    if (drafts.get(id) !== pending) return;
    if (!confirmed(receipt, attempt.requestId)) throw new Error('Message not confirmed. Check this chat before retrying.');
    drafts.delete(id);
    return receipt;
  } catch (error) {
    if (drafts.get(id) !== pending) return;
    if (pending !== draft && pending.attempt && error instanceof ApiError && [400, 404, 409, 413, 429].includes(error.status)) {
      // A rejected edit says nothing about an earlier send. Restore its key without losing the edit.
      const replay = pending.attempt === draft.attempt;
      if (!replay && draft.attempt && !draft.attempt.rejected) drafts.set(id, draft);
      else if (needsNewRequest(error, replay)) drafts.set(id, { ...pending, attempt: undefined });
      else if (!replay) {
        // Keep the target so an unchanged retry cannot silently move to another workspace or run.
        drafts.set(id, { ...pending, attempt: { ...pending.attempt, rejected: true } });
      }
    }
    throw error;
  }
}
