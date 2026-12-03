import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { RuntimeError, type PreparedAttachment } from '@pipal/core';
import { attachmentBatchLimit, uploadLimit, type AttachmentInfo } from '@pipal/core/contracts';
import { imageSize } from 'image-size';
import { HTTPException } from 'hono/http-exception';
import { processPdf } from './pdf.ts';

type Upload = AttachmentInfo & { size: number };
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
let photon: ReturnType<typeof createNodePhotonImages> | undefined;

export function photonImages() {
  return photon ??= createNodePhotonImages({ idleMs: 5_000 });
}

function contentType(bytes: Buffer) {
  const header = bytes.toString('latin1', 0, 12);
  if (header.startsWith('%PDF-')) return 'application/pdf';
  if (bytes.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
}

function uploadName(encoded?: string) {
  let name = '';
  try { name = decodeURIComponent(encoded ?? '').trim(); } catch { /* Rejected below. */ }
  if (!name || name.length > 255 || /[\x00-\x1f\x7f/\\]/u.test(name)) {
    throw new RuntimeError(400, 'Supply a filename of up to 255 characters.');
  }
  return name;
}

export function createUploads(dataDir: string) {
  const root = join(dataDir, 'uploads');
  let preparing = 0;

  async function save(encodedName: string | undefined, declaredType: string | undefined, bytes: Buffer) {
    const name = uploadName(encodedName);
    if (bytes.length > uploadLimit) throw new HTTPException(413, { message: 'Attachments must be 10 MiB or smaller.' });
    const mimeType = contentType(bytes);
    if (!mimeType || mimeType !== declaredType?.split(';')[0].trim().toLowerCase()) {
      throw new HTTPException(415, { message: 'Choose a PNG, JPEG, WebP, GIF, or PDF matching its content type.' });
    }
    if (mimeType.startsWith('image/')) {
      let dimensions;
      try { dimensions = imageSize(bytes); } catch { throw new RuntimeError(400, 'The image header is unreadable.'); }
      if (!dimensions.width || !dimensions.height || dimensions.width * dimensions.height > 32_000_000) {
        throw new RuntimeError(400, 'Choose an image with valid dimensions up to 32 megapixels.');
      }
    }
    const id = randomUUID();
    const info: Upload = { id, name, mimeType, size: bytes.length };
    const dir = join(root, id);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(dir, { mode: 0o700 });
    try {
      await writeFile(join(dir, 'original'), bytes, { mode: 0o600 });
      await writeFile(join(dir, 'metadata.json'), JSON.stringify(info), { mode: 0o600 });
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return info;
  }

  async function metadata(id: string): Promise<Upload> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new RuntimeError(404, 'Attachment not found.');
    try {
      return JSON.parse(await readFile(join(root, id, 'metadata.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new RuntimeError(404, 'Attachment not found.');
      throw error;
    }
  }

  const originalPath = (id: string) => join(root, id, 'original');
  const original = (file: Upload) => openAsBlob(originalPath(file.id));

  async function prepare(ids: readonly string[], vision: boolean): Promise<PreparedAttachment[]> {
    if (preparing >= 2) throw new RuntimeError(429, 'Other attachments are being prepared. Try again shortly.');
    preparing++;
    try {
      const uploads = await Promise.all(ids.map(metadata));
      if (uploads.reduce((sum, file) => sum + file.size, 0) > attachmentBatchLimit) {
        throw new HTTPException(413, { message: 'Choose up to 20 MiB of attachments per message.' });
      }
      if (!vision && uploads.some(file => file.mimeType.startsWith('image/'))) {
        throw new RuntimeError(400, 'Choose a model that supports images to send this attachment.');
      }
      const attachments: PreparedAttachment[] = [];
      let preparedBytes = 0;
      for (const file of uploads) {
        const { id, name, mimeType } = file;
        let parts: PreparedAttachment['parts'];
        let mode: string | undefined;
        if (mimeType === 'application/pdf') {
          try { parts = await processPdf(originalPath(id), vision); }
          catch (error) { throw new RuntimeError(400, name + ': ' + (error instanceof Error ? error.message : 'Could not read this PDF.')); }
          mode = vision ? 'Page text and images' : 'Page text';
        } else {
          const bytes = await readFile(originalPath(id));
          // Photon sniffs the bytes. Request a static encoding for formats with animation
          // so a provider that accepts only still images can replay the conversation.
          const animated = mimeType === 'image/gif'
            || (mimeType === 'image/webp' && bytes.toString('latin1', 12, 16) === 'VP8X' && (bytes[20] & 2) !== 0)
            || (mimeType === 'image/png' && bytes.subarray(0, Math.max(0, bytes.indexOf('IDAT'))).includes('acTL'));
          const sourceType = animated ? 'application/octet-stream' : mimeType;
          const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const image = await (await photonImages()).prepare(view, sourceType, {
            maxWidth: 2000, maxHeight: 2000, maxBytes: 2 * 1024 * 1024
          });
          if (!image) throw new RuntimeError(400, name + ' could not be decoded as an image.');
          parts = [{ type: 'image', data: image.data, mimeType: image.mimeType }];
        }
        parts.unshift({ type: 'text', text: 'File: ' + name });
        preparedBytes += parts.reduce((sum, part) => sum + (part.type === 'image' ? part.data.length : Buffer.byteLength(part.text)), 0);
        if (preparedBytes > 12 * 1024 * 1024) {
          throw new HTTPException(413, { message: 'The prepared attachments are too large. Send fewer pages or files together.' });
        }
        attachments.push({ id, name, mimeType, mode, parts });
      }
      return attachments;
    } finally { preparing--; }
  }
  return { save, metadata, original, prepare };
}
