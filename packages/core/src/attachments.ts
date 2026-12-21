import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { formatMessageText, type AttachmentInfo, type AttachmentInput, type MessageAttachment, type TextFile } from './contracts.ts';

export type PreparedAttachment = AttachmentInfo & { parts: (TextContent | ImageContent)[] };

// Keep filenames on one line in model inputs. Display and retry identity use the originals.
export function modelFilename(name: string) {
  return JSON.stringify(name).replace(/[\u0085\u2028\u2029\p{Bidi_Control}]/gu, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

function modelFile({ name, text }: TextFile): TextFile {
  const label = modelFilename(name);
  const tags = new Set(Array.from((label + '\n' + text).matchAll(/<\/?(file(?:_\d+)?)[\s/>]/gu), match => match[1]));
  let tag = 'file';
  for (let n = 1; tags.has(tag); n++) tag = 'file_' + n;
  return { name: label, text: `<${tag}>\n${text}\n</${tag}>` };
}

// Upload IDs identify immutable originals. A retry may prepare them differently after a model change.
export function sameAttachments(files: MessageAttachment[], inputs: readonly AttachmentInput[]) {
  return files.length === inputs.length && files.every((file, i) => {
    const input = inputs[i];
    return typeof input === 'string' ? 'id' in file && file.id === input
      : 'text' in file && file.name === input.name && file.text === input.text;
  });
}

export function attachmentMessage(text: string, inputs: readonly AttachmentInput[], uploads: readonly PreparedAttachment[]) {
  const prompt: (TextContent | ImageContent)[] = [];
  let next = 0;
  const attachments = inputs.map(file => {
    if (typeof file !== 'string') {
      text = formatMessageText(text, [modelFile(file)]);
      return file;
    }
    // Keep adjacent text together and each PDF's pages with its label.
    if (text) prompt.push({ type: 'text', text });
    text = '';
    const { id, name, mimeType, mode, parts } = uploads[next++];
    prompt.push(...parts);
    return { id, name, mimeType, ...(mode && { mode }) };
  });
  if (text) prompt.push({ type: 'text', text });
  return { prompt, attachments };
}
