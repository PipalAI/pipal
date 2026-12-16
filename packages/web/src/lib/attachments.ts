import { attachmentBatchLimit, attachmentCount, formatMessageText, messageLimit, uploadLimit, type AttachmentInfo, type ConversationSummary } from '@pipal/core/contracts';
import { request } from './api';

export type DraftAttachment =
  | { kind: 'missing'; name: string }
  | { kind: 'text'; name: string; text: string }
  | { kind: 'upload'; name: string; mimeType: string; size: number; file?: File; uploadId?: string };

export type DraftSettings = Pick<ConversationSummary, 'model' | 'thinkingLevel' | 'project' | 'location'> & {
  /** Unset follows the workspace default. */
  yolo?: boolean;
};
export type Draft = {
  text: string; attachments: DraftAttachment[];
  settings?: DraftSettings;
  creation?: DraftSettings & { title: string; autoTitle?: boolean; requestId: string };
  attempt?: { requestId: string; digest: string; timezone?: string; steerId?: string };
};
const fileTypes = new Map([
  ['pdf', 'application/pdf'], ['png', 'image/png'], ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'],
]);
const binaryTypes = new Set(fileTypes.values());
const fileHint = 'Choose UTF-8 text, a PNG, JPEG, GIF, WebP, or a PDF.';

export function draftTextFiles(attachments: DraftAttachment[]) {
  return attachments.flatMap(item => item.kind === 'text' ? [{ name: item.name, text: item.text }] : []);
}

export async function readAttachment(file: File): Promise<DraftAttachment> {
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  const type = !file.type || file.type === 'application/octet-stream' ? fileTypes.get(extension) : file.type;
  if (type && binaryTypes.has(type)) {
    if (!file.size) throw new Error(`${file.name} is empty.`);
    if (file.size > uploadLimit) throw new Error(`${file.name} exceeds the 10 MiB file limit.`);
    return { kind: 'upload', name: file.name, file, mimeType: type, size: file.size };
  }
  // A UTF-8 file that fits in the message has at most three bytes per UTF-16 code unit.
  if (file.size > messageLimit * 3) throw new Error(`${file.name} exceeds the 32,768-character text limit. ${fileHint}`);
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw new Error(`Could not read ${file.name}. ${fileHint}`); }
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(text)) throw new Error(`${file.name} contains binary data. ${fileHint}`);
  return { kind: 'text', name: file.name, text };
}

// The caller commits the staged batch only after all files pass validation.
export function addAttachment(attachments: DraftAttachment[], added: DraftAttachment, text: string) {
  const missing = attachments.findIndex(item => item.kind === 'missing' && item.name === added.name);
  if (missing >= 0) attachments[missing] = added;
  else attachments.push(added);
  const binaries = attachments.filter(item => item.kind === 'upload');
  if (binaries.length > attachmentCount) throw new Error('Attach up to four images or PDFs per message.');
  if (binaries.reduce((bytes, item) => bytes + item.size, 0) > attachmentBatchLimit) {
    throw new Error('The attached images and PDFs must total 20 MiB or less.');
  }
  if (formatMessageText(text.trim(), draftTextFiles(attachments)).length > messageLimit) throw new Error('The message and text files must fit within 32,768 characters.');
}

export async function uploadAttachments(attachments: DraftAttachment[], uploaded: () => void) {
  const ids: string[] = [];
  for (const item of attachments) {
    if (item.kind !== 'upload') continue;
    if (!item.uploadId) {
      if (!item.file) throw new Error('Reattach ' + item.name + ' before sending.');
      const metadata = await request<AttachmentInfo>('uploads', {
        method: 'POST', headers: { 'Content-Type': item.mimeType, 'X-Filename': encodeURIComponent(item.name) },
        body: item.file,
      }, `Could not upload ${item.name}.`);
      item.uploadId = metadata.id;
      uploaded();
    }
    ids.push(item.uploadId);
  }
  return ids;
}
