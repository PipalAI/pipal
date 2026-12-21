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

async function prepareImage(id: string, label?: string, mode?: string) {
  const [attachment] = await uploads.prepare([id], true);
  expect(attachment.mode).toBe(mode);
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
  const mode = ext === 'png' ? 'Still image · 2×2 px' : 'Still image · PNG · 2×2 px';
  const image = await prepareImage(info.id, `File: "${name}" (${mode})`, mode);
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

it('accepts lossless WebP files shorter than the extended header', async () => {
  const bytes = Buffer.from('UklGRhQAAABXRUJQVlA4TAgAAAAvAYAAEIiICA==', 'base64');
  const { id } = await uploads.save('tiny.webp', 'image/webp', bytes);
  const image = await prepareImage(id, 'File: "tiny.webp" (original 2×3 px)');
  expect(image.data).toBe(bytes.toString('base64'));
});

it('turns PNG pixels upright before sending, even when the original carries eXIf', async () => {
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAcAAAANCAYAAABlyXS1AAAAGmVYSWZJSSoACAAAAAEAEgEDAAEAAAAGAAAAAAAAALdIESkAAAAEc0JJVAgICAh8CGSIAAAAAXNSR0IArs4c6QAAABdJREFUGJVjVHDc9J8BB2DCJTEqSbEkABqZAizUWq21AAAAAElFTkSuQmCC',
    'base64'
  );
  const { id } = await uploads.save('turned.png', 'image/png', bytes);
  const image = await prepareImage(id, undefined, 'Orientation applied · 13×7 px');
  const encoded = Buffer.from(image.data, 'base64');
  expect([encoded.readUInt32BE(16), encoded.readUInt32BE(20)]).toEqual([13, 7]);
});

it.each([
  { width: 2, height: 3, prepared: [3, 2], mode: 'Orientation applied · 3×2 px' },
  { width: 2, height: 4, prepared: [4, 2], lateExif: true, mode: 'Orientation applied · 4×2 px' },
  { width: 100, height: 3000, prepared: [2000, 67], mode: 'Orientation applied · Resized from 3000×100 to 2000×67 px' }
])('applies EXIF orientation before labeling a $width×$height JPEG', async ({ width, height, prepared, lateExif, mode }) => {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillRect(0, 0, width, height);
  const jpeg = canvas.toBuffer('image/jpeg');
  // EXIF orientation 6 rotates the stored image 90° clockwise.
  const exif = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010006000000000000', 'hex');
  // APP1 can follow the size header, beyond the upload header reader's stopping point.
  const offset = lateExif ? jpeg.indexOf(Buffer.from('ffda', 'hex')) : 2;
  const bytes = Buffer.concat([jpeg.subarray(0, offset), exif, jpeg.subarray(offset)]);
  const { id } = await uploads.save('rotated.jpg', 'image/jpeg', bytes);
  const image = await prepareImage(id, `File: "rotated.jpg" (${mode})`, mode);
  const decoded = await loadImage(Buffer.from(image.data, 'base64'));
  expect(image.mimeType).toBe('image/jpeg');
  expect([decoded.width, decoded.height]).toEqual(prepared);
});

it('uses the upright dimensions when Pi converts an EXIF-rotated WebP', async () => {
  // A 2×3 WebP with EXIF orientation 6.
  const bytes = Buffer.from('UklGRnIAAABXRUJQVlA4WAoAAAAIAAAAAQAAAgAAVlA4IDIAAADwAQCdASoCAAMAAIAOJaACdLoB+AAEgwAA/vwwu//oxP9Cy/oxP/0Yn/9CTsHB/tAAAEVYSUYaAAAASUkqAAgAAAABABIBAwABAAAABgAAAAAAAAA=', 'base64');
  const { id } = await uploads.save('shot.webp', 'image/webp', bytes);
  const mode = 'Orientation applied · PNG · 3×2 px';
  const image = await prepareImage(id, `File: "shot.webp" (${mode})`, mode);
  const decoded = await loadImage(Buffer.from(image.data, 'base64'));
  expect([decoded.width, decoded.height]).toEqual([3, 2]);
});

it('reports a byte-limit re-encode even when the format and size stay the same', async () => {
  const jpeg = createCanvas(2, 3).toBuffer('image/jpeg');
  // Legal JPEG comments put the original over the 2 MiB base64 limit.
  const comment = Buffer.alloc(65534);
  comment.writeUInt16BE(0xfffe);
  comment.writeUInt16BE(comment.length - 2, 2);
  const bytes = Buffer.concat([jpeg.subarray(0, 2), ...Array(25).fill(comment), jpeg.subarray(2)]);
  const { id } = await uploads.save('comments.jpg', 'image/jpeg', bytes);
  const image = await prepareImage(id, undefined, 'Re-encoded · 2×3 px');
  expect(image.mimeType).toBe('image/jpeg');
  expect(image.data.length).toBeLessThanOrEqual(2 * 1024 * 1024);
});

it('preserves partial alpha when resizing to PNG', async () => {
  const ctx = createCanvas(2200, 4).getContext('2d');
  ctx.fillStyle = 'rgba(255, 0, 0, 0.5)';
  ctx.fillRect(0, 0, 2200, 4);
  const { id } = await uploads.save('alpha.png', 'image/png', ctx.canvas.toBuffer('image/png'));
  const image = await prepareImage(id, undefined, 'Resized from 2200×4 to 2000×4 px');
  expect(image.mimeType).toBe('image/png');
  expect(await firstPixel(image.data)).toEqual([255, 0, 0, 128]);
});

it('fits uploads to both the pixel and base64 limits', async () => {
  const wide = createCanvas(3000, 100);
  const { id } = await uploads.save('wide.png', 'image/png', wide.toBuffer('image/png'));
  const wideImage = await prepareImage(id, undefined, 'Resized from 3000×100 to 2000×67 px');
  const image = await loadImage(Buffer.from(wideImage.data, 'base64'));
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
  const converted = await prepareImage(noisy.id, undefined, 'JPEG · 1024×640 px');
  expect(converted.mimeType).toBe('image/jpeg');
  expect(converted.data.length).toBeLessThanOrEqual(maxBytes);
});
