import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { expect, it } from 'vitest';
import { processPdf } from '../src/pdf.ts';

async function convertPdf(data: Buffer, vision: boolean, mode?: string) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pipal-pdf-'));
  const path = join(dir.path, 'original');
  await writeFile(path, data);
  const pdf = await processPdf(path, vision);
  if (mode !== undefined) expect(pdf.mode).toBe(mode);
  return pdf.parts;
}

// Build a small real PDF with a standard font, page contents, and a cross-reference table.
const pdf = (...pages: string[]) => pdfWithCatalog('', ...pages);

function pdfWithCatalog(catalog: string, ...pages: string[]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R ' + catalog + ' >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  for (const stream of pages) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    );
  }
  let contents = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = contents.length;
    contents += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const start = contents.length;
  contents += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  contents += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(contents, 'ascii');
}

const textPage = 'BT /F1 10 Tf 10 40 Td (Hello Pipal) Tj ET';
const graphic = '1 0 0 rg 20 20 60 60 re f';

it('extracts selectable text and preserves page order for text-only models', async () => {
  const parts = await convertPdf(pdf(textPage, graphic), false, 'Text from 1 of 2 pages');
  expect(parts).toEqual([
    { type: 'text', text: 'Page 1\nHello Pipal' },
    { type: 'text', text: 'Page 2\n[No selectable text on this page.]' }
  ]);
});

it('keeps viewer page labels alongside physical numbers and omits redundant or unsafe labels', async () => {
  const labels = '/PageLabels << /Nums [0 << /S /r >> 1 << /P (A-) /S /D /St 7 >> 2 << /S /D /St 3 >> ' +
    '3 << /P (Split\\nline) >> 4 << /P (' + 'a'.repeat(65) + ') >>] >>';
  const parts = await convertPdf(pdfWithCatalog(labels, textPage, textPage, graphic, graphic, graphic), false);
  expect(parts.map(part => part.type === 'text' && part.text.split('\n')[0])).toEqual([
    'Page 1 (label "i")', 'Page 2 (label "A-7")', 'Page 3', 'Page 4', 'Page 5'
  ]);
});

it('keeps identifiers and URLs intact across font changes and preserves word and line breaks', async () => {
  const page = 'BT /F1 2 Tf 1 90 Td (https://har) Tj /F1 2.1 Tf (vest.invalid/sale) Tj ' +
    '0 -8 Td (Rate) Tj 22 0 Td (100) Tj /F1 2 Tf (.15) Tj /F1 2.1 Tf ( units) Tj ET';
  expect(await convertPdf(pdf(page), false)).toEqual([
    { type: 'text', text: 'Page 1\nhttps://harvest.invalid/sale\nRate 100.15 units' }
  ]);
});

it('preserves raised numbers without merging them into amounts or changing decimal digits', async () => {
  const page = 'BT /F1 10 Tf 5 85 Td (10) Tj /F1 7 Tf 4 Ts (-) Tj /F1 6 Tf (3) Tj ' +
    '0 Ts /F1 10 Tf ( m) Tj /F1 7 Tf 4 Ts (2) Tj ' +
    '0 Ts /F1 10 Tf 0 -18 Td ($25.00) Tj /F1 7 Tf 4 Ts (1) Tj ' +
    '0 Ts /F1 10 Tf 0 -18 Td ($19.) Tj /F1 7 Tf 4 Ts (99) Tj ET';
  expect(await convertPdf(pdf(page), false)).toEqual([
    { type: 'text', text: 'Page 1\n10⁻³ m²\n$25.00¹\n$19.99' }
  ]);
});

it('keeps separately positioned amounts apart even when columns are drawn right to left', async () => {
  const page = 'BT /F1 3 Tf 80 90 Td (20) Tj -40 0 Td (100.15) Tj -35 0 Td (Apples) Tj ' +
    '75 -5 Td (99) Tj -40 0 Td (7.80) Tj -35 0 Td (Pears) Tj ET';
  const rotated = 'q 0 1 -1 0 100 0 cm ' + page + ' Q';
  const rows = 'BT /F1 10 Tf 5 90 Td (A) Tj 6.67 -10 Td (B) Tj ET';
  expect(await convertPdf(pdf(page, rotated, rows), false)).toEqual([
    { type: 'text', text: 'Page 1\n20 100.15 Apples\n99 7.80 Pears' },
    { type: 'text', text: 'Page 2\n20 100.15 Apples\n99 7.80 Pears' },
    { type: 'text', text: 'Page 3\nA\nB' }
  ]);
});

it('renders the actual page contents and accepts graphics-only PDFs for vision', async () => {
  const raster = 'q 10 0 0 10 10 10 cm BI /W 1 /H 1 /BPC 8 /CS /RGB /F /AHx ID 0000FF> EI Q';
  const parts = await convertPdf(pdf(graphic + '\n' + raster), true, 'Page images only');
  expect(parts).toHaveLength(2);
  const image = parts[1];
  if (image.type !== 'image') throw new Error('Expected a page image.');
  expect(image.mimeType).toBe('image/png');
  const decoded = await loadImage(Buffer.from(image.data, 'base64'));
  expect(decoded.width).toBe(1536);
  const context = createCanvas(100, 100).getContext('2d');
  context.drawImage(decoded, 0, 0, 100, 100);
  expect([...context.getImageData(50, 50, 1, 1).data]).toEqual([255, 0, 0, 255]);
  expect([...context.getImageData(15, 85, 1, 1).data]).toEqual([0, 0, 255, 255]);
  expect([...context.getImageData(0, 0, 1, 1).data]).toEqual([255, 255, 255, 255]);
});

it('reports partial text coverage without discounting the page images', async () => {
  const parts = await convertPdf(pdf(graphic, textPage), true, 'Page images · Text from 1 of 2 pages');
  expect(parts.filter(part => part.type === 'image')).toHaveLength(2);
});

it('encodes gray text pages losslessly and keeps even faint color near the bottom', async () => {
  const page = textPage + ' 0.5 g 10 0 80 25 re f';
  const parts = await convertPdf(pdf(page, page + ' 0.5 0.5 0.51 rg 49 0 2 2 re f'), true);
  for (const [index, expected] of [[1, [128, 128, 128, 255]], [3, [128, 128, 130, 255]]] as const) {
    const image = parts[index];
    if (image.type !== 'image') throw new Error('Expected a rendered page.');
    expect(image.mimeType).toBe('image/png');
    const bytes = Buffer.from(image.data, 'base64');
    expect(bytes[25]).toBe(index === 1 ? 0 : 6); // PNG color type in IHDR.
    const decoded = await loadImage(bytes);
    const ctx = createCanvas(decoded.width, decoded.height).getContext('2d');
    ctx.drawImage(decoded, 0, 0);
    expect([...ctx.getImageData(decoded.width / 2, decoded.height - 10, 1, 1).data]).toEqual(expected);
  }
});

it('uses JPEG directly for a scan with few matching neighbours even when its PNG would fit', async () => {
  const size = 1536;
  const pixels = Buffer.alloc(size * size);
  // Repeat the same noisy line so PNG compresses well despite the horizontal variation.
  const row = Buffer.alloc(size);
  for (let x = 0; x < size; x++) row[x] = (x * 97) % 251;
  pixels.fill(row);
  const raster = `q 100 0 0 100 0 0 cm BI /W ${size} /H ${size} /BPC 8 /CS /G /F [/AHx /Fl] ID ${deflateSync(pixels).toString('hex')}> EI Q`;
  const [, image] = await convertPdf(pdf(raster), true);
  expect(image).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
});

it('rejects scans on text-only models, unreadable inputs, and excessive page counts', async () => {
  await expect(convertPdf(pdf(graphic), false)).rejects.toThrow(/no selectable text/);
  await expect(convertPdf(Buffer.from('%PDF-1.4\nnot a PDF'), true)).rejects.toThrow(/could not be read/);
  await expect(convertPdf(pdf(...Array(13).fill(textPage)), false)).rejects.toThrow(/12 pages/);
});

it('rejects a scan above the decode budget instead of returning a blank page', async () => {
  const pixels = deflateSync(Buffer.alloc(5000 * 625)).toString('hex');
  const oversized = `q 100 0 0 100 0 0 cm BI /W 5000 /H 5000 /BPC 1 /CS /G /F [/AHx /Fl] ID ${pixels}> EI Q`;
  await expect(convertPdf(pdf(oversized), true)).rejects.toThrow(/24 megapixels/);
});

it('accepts the exact text limit and rejects longer documents across page boundaries', async () => {
  const half = 'a'.repeat(16_384);
  const page = `BT /F1 0.001 Tf 1 1 Td (${half}) Tj ET`;
  const parts = await convertPdf(pdf(page, page), false);
  expect(parts).toEqual([
    { type: 'text', text: 'Page 1\n' + half },
    { type: 'text', text: 'Page 2\n' + half }
  ]);
  // More text chunks are already queued when the worker reaches the limit.
  const table = 'BT /F1 1 Tf 1 90 Td 1 TL ' + '(Row   21   182   9   300   100   200   700) Tj T* '.repeat(50) + 'ET';
  await expect(convertPdf(pdf(page, page, table), false)).rejects.toThrow(/32,768/);
});

it('sends a JPEG for a detailed page whose lossless rendering exceeds 512 KiB', async () => {
  // A deterministic noise image exercises the photo/scan path without a binary fixture.
  const pixels = Buffer.alloc(384 * 384 * 3);
  let seed = 1;
  for (let i = 0; i < pixels.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    pixels[i] = seed >>> 24;
  }
  const raster = `q 100 0 0 100 0 0 cm BI /W 384 /H 384 /BPC 8 /CS /RGB /F /AHx ID ${pixels.toString('hex')}> EI Q`;
  const [, image] = await convertPdf(pdf(raster), true);
  if (image.type !== 'image') throw new Error('Expected a rendered page.');
  expect(image.mimeType).toBe('image/jpeg');
  expect(image.data.length).toBeLessThanOrEqual(3 * 1024 * 1024);
  const bytes = Buffer.from(image.data, 'base64');
  expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);
  expect((await loadImage(bytes)).width).toBe(1536);
});
