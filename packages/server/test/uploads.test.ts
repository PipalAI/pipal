import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { beforeEach, expect, it, vi } from 'vitest';
import { projectCoding } from '../src/project-coding.ts';
import { createUploads } from '../src/uploads.ts';
import { animations, firstPixel } from './image-fixtures.ts';

vi.mock('@earendil-works/pi-durable/images/pi-images/node', { spy: true });

let uploads: ReturnType<typeof createUploads>;
beforeEach(async ({ onTestFinished }) => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'pipal-uploads-'));
  onTestFinished(dir.remove);
  uploads = createUploads(dir.path);
});

async function prepareImage(id: string, label?: string) {
  const [attachment] = await uploads.prepare([id], true);
  if (label !== undefined) expect(attachment.parts[0]).toEqual({ type: 'text', text: label });
  const image = attachment.parts[1];
  if (image?.type !== 'image') throw new Error('Expected an image attachment.');
  return image;
}

it('passes through a static PNG using one lazily shared processor across uploads and project reads', async () => {
  const canvas = createCanvas(2, 2);
  canvas.getContext('2d').fillRect(0, 0, 2, 2);
  const bytes = canvas.toBuffer('image/png');
  const data = bytes.toString('base64');
  const coding = projectCoding({
    file: async () => ({ stdout: JSON.stringify({ data, size: bytes.length, mtimeMs: 0 }), stderr: '' })
  });
  const read = coding.tools!.find(tool => tool.name === 'read')!;
  const { id } = await uploads.save('dot.png', 'image/png', bytes);
  expect(createNodePiImages).not.toHaveBeenCalled();
  const [upload, project] = await Promise.all([
    prepareImage(id), read.execute({ path: 'dot.png' } as never, { agent: async () => ({}) } as never, {} as never)
  ]);
  expect(upload).toEqual({ type: 'image', mimeType: 'image/png', data });
  expect(project.output).toEqual([upload]);
  expect(createNodePiImages).toHaveBeenCalledExactlyOnceWith({ idleMs: 5_000 });
});

it.each(animations)('keeps the original %s animation and sends a still to the model', async (ext, mimeType, base64) => {
  const name = `two-frames.${ext}`;
  const bytes = Buffer.from(base64, 'base64');
  const info = await uploads.save(name, mimeType, bytes);
  expect(info).toMatchObject({ name, mimeType, size: bytes.length });
  const image = await prepareImage(info.id);
  expect(image.mimeType).toBe('image/png');
  expect(image.data).not.toBe(base64);
  expect(Buffer.from(image.data, 'base64').includes('acTL')).toBe(false);
  expect(await firstPixel(image.data)).toEqual([255, 0, 0, 255]);
  expect(Buffer.from(await (await uploads.original(info)).arrayBuffer())).toEqual(bytes);
});

it.each(['image/jpeg', 'image/webp'] as const)('keeps a small static %s byte-for-byte in model input', async mimeType => {
  const canvas = createCanvas(2, 2);
  const ctx = canvas.getContext('2d');
  ctx.fillRect(0, 0, 2, 2);
  const bytes = canvas.toBuffer(mimeType);
  const name = 'static.' + mimeType.split('/')[1];
  const { id } = await uploads.save(name, mimeType, bytes);
  const image = await prepareImage(id, `File: "${name}" (original 2×2 px)`);
  expect(image).toEqual({ type: 'image', mimeType, data: bytes.toString('base64') });
});

it.each([
  { width: 2, height: 3, prepared: [3, 2], label: 'File: "rotated.jpg" (original 3×2 px)' },
  { width: 100, height: 3000, prepared: [2000, 67], label: 'File: "rotated.jpg" (resized from 3000×100 to 2000×67 px)' }
])('applies EXIF orientation before labeling a $width×$height JPEG', async ({ width, height, prepared, label }) => {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillRect(0, 0, width, height);
  const jpeg = canvas.toBuffer('image/jpeg');
  // EXIF orientation 6 rotates the stored image 90° clockwise.
  const exif = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010006000000000000', 'hex');
  const bytes = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
  const { id } = await uploads.save('rotated.jpg', 'image/jpeg', bytes);
  const image = await prepareImage(id, label);
  const decoded = await loadImage(Buffer.from(image.data, 'base64'));
  expect(image.mimeType).toBe('image/jpeg');
  expect([decoded.width, decoded.height]).toEqual(prepared);
});

it('uses the upright dimensions when Pi converts an EXIF-rotated WebP', async () => {
  // A 2×3 WebP with EXIF orientation 6.
  const bytes = Buffer.from('UklGRnIAAABXRUJQVlA4WAoAAAAIAAAAAQAAAgAAVlA4IDIAAADwAQCdASoCAAMAAIAOJaACdLoB+AAEgwAA/vwwu//oxP9Cy/oxP/0Yn/9CTsHB/tAAAEVYSUYaAAAASUkqAAgAAAABABIBAwABAAAABgAAAAAAAAA=', 'base64');
  const { id } = await uploads.save('shot.webp', 'image/webp', bytes);
  const image = await prepareImage(id, 'File: "shot.webp" (original 3×2 px)');
  const decoded = await loadImage(Buffer.from(image.data, 'base64'));
  expect([decoded.width, decoded.height]).toEqual([3, 2]);
});

it('fits uploads to both the pixel and base64 limits', async () => {
  const wide = createCanvas(3000, 100);
  const { id } = await uploads.save('wide.png', 'image/png', wide.toBuffer('image/png'));
  const image = await loadImage(Buffer.from((await prepareImage(id)).data, 'base64'));
  expect([image.width, image.height]).toEqual([2000, 67]);

  const ctx = createCanvas(1024, 640).getContext('2d');
  const pixels = ctx.createImageData(1024, 640);
  let state = 1;
  for (let i = 0; i < pixels.data.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    pixels.data.set([state >>> 24, state >>> 16 & 255, state >>> 8 & 255, 255], i);
  }
  ctx.putImageData(pixels, 0, 0);
  const bytes = ctx.canvas.toBuffer('image/png');
  const maxBytes = 2 * 1024 * 1024;
  expect(bytes.toString('base64').length).toBeGreaterThan(maxBytes);
  const noisy = await uploads.save('noisy.png', 'image/png', bytes);
  expect((await prepareImage(noisy.id)).data.length).toBeLessThanOrEqual(maxBytes);
});
