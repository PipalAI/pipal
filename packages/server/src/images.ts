import type { ImageProcessor } from '@earendil-works/pi-durable/tools';
import { RuntimeError } from '@pipal/core';
import type { AttachmentInfo } from '@pipal/core/contracts';

const loadImages = () => import('@earendil-works/pi-durable/images/pi-images/node');
let processor: Promise<ImageProcessor> | undefined;

export const images: ImageProcessor = {
  async prepare(bytes, mimeType, limits) {
    processor ??= loadImages()
      .then(({ createNodePiImages }) => createNodePiImages({ idleMs: 5_000 }));
    return (await processor).prepare(bytes, mimeType, limits);
  }
};

export type ImageInfo = { pixels: string; still: boolean; oriented: boolean };

export async function imageInfo(bytes: Buffer, mimeType: string): Promise<ImageInfo> {
  const { imageDimensions, exifOrientation, detectSupportedImageMimeType } = await loadImages();
  const dimensions = imageDimensions(bytes, mimeType);
  if (!dimensions) throw new RuntimeError(400, 'The image header is unreadable.');
  const { width, height } = dimensions;
  if (!width || !height || width * height > 32_000_000) {
    throw new RuntimeError(400, 'Choose an image with valid dimensions up to 32 megapixels.');
  }
  const orientation = exifOrientation(bytes);
  const pixels = orientation >= 5 ? `${height}×${width}` : `${width}×${height}`;
  // Pi excludes APNG from the formats it can send intact.
  const still = mimeType === 'image/gif' || (mimeType === 'image/png' && !detectSupportedImageMimeType(bytes))
    || (mimeType === 'image/webp' && bytes.toString('latin1', 12, 16) === 'VP8X' && (bytes[20] & 2) !== 0);
  return { pixels, still, oriented: orientation !== 1 };
}

export async function processImage(bytes: Buffer, { name, mimeType, image }: AttachmentInfo & { image?: ImageInfo }) {
  const { pixels, still, oriented } = image ?? await imageInfo(bytes, mimeType);
  const maxBytes = 2 * 1024 * 1024;
  // A generic type forces Pi to encode one frame, even when it can pass the animation through.
  const result = await images.prepare(bytes, still ? 'application/octet-stream' : mimeType, {
    maxWidth: 2000, maxHeight: 2000, maxBytes
  });
  if (!result) throw new RuntimeError(400, name + ' could not be decoded as an image.');

  const notes = [];
  if (still) notes.push('Still image');
  if (oriented) notes.push('Orientation applied');
  if (result.mimeType !== mimeType) notes.push(result.mimeType === 'image/jpeg' ? 'JPEG' : 'PNG');
  if (result.resized) {
    const { from, to } = result.resized;
    notes.push(`Resized from ${from.width}×${from.height} to ${to.width}×${to.height} px`);
  } else {
    if (!notes.length && 4 * Math.ceil(bytes.length / 3) > maxBytes) notes.push('Re-encoded');
    if (notes.length) notes.push(pixels + ' px');
  }
  const mode = notes.join(' · ') || undefined;
  const part = { type: 'image' as const, data: result.data, mimeType: result.mimeType };
  return { part, mode, description: mode ?? 'original ' + pixels + ' px' };
}
