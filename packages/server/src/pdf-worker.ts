import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { crc32, deflateSync } from 'node:zlib';
import { createCanvas, type Canvas } from '@napi-rs/canvas';
import { getDocument, PasswordException, VerbosityLevel, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api.js';
import type { PdfPart, PdfResult } from './pdf.ts';

// Native canvas and decoded buffers live outside V8's heap. Sample RSS on a separate thread
// so the check still runs while a synchronous decoder occupies this thread.
new Worker(`
  setInterval(() => {
    if (process.memoryUsage.rss() > 1024 ** 3) process.kill(process.pid, 'SIGKILL');
  }, 25);
`, { eval: true }).unref();

const maxPages = 12;
const maxPageEdge = 1536;
const maxText = 32_768;
const maxPngBytes = 512 * 1024;
// The full-page scan scores 0.50 after scaling, below text and flat graphics.
const minMatchingNeighbours = 0.55;
const maxEncodedPageBytes = 3 * 1024 * 1024;
const maxEncodedDocumentBytes = 6 * 1024 * 1024;
const resources = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));

class PdfInputError extends Error {}

function joinType(previous: TextItem | undefined, item: TextItem, wasRaised: boolean) {
  if (!previous) return '';
  if (previous.hasEOL) return '\n';
  if (!previous.str || !item.str || previous.str.endsWith(' ') || item.str.startsWith(' ')) return '';

  // PDF.js may omit gaps across form objects and cells painted out of order.
  // Join only adjacent runs on the same baseline, allowing kerning and superscripts.
  if (previous.dir !== 'ltr' || item.dir !== 'ltr') return ' ';
  const [a, b, , , x, y] = previous.transform;
  const dx = item.transform[4] - x, dy = item.transform[5] - y;
  const scale = Math.hypot(a, b);
  const height = Math.max(previous.height, item.height);
  if (!scale || !height) return ' ';
  const rise = (a * dy - b * dx) / scale;
  if (Math.abs(rise) > height * 0.75) return '\n';
  const gap = (a * dx + b * dy) / scale - previous.width;
  if (Math.abs(gap) > height * 0.15) return ' ';

  // Preserve the typography of short raised numbers (10⁶, $25.00¹) without guessing their meaning.
  // A font change can split the sign and digits. Leave explicit decimal separators alone.
  const raised = rise >= height * 0.25 && item.height <= height * 0.8 && /[\p{L}\d)]$/u.test(previous.str);
  if ((raised || (wasRaised && rise === 0)) && /^(?:[+−-]?\d{1,3}|[+−-])$/.test(item.str)) return 'superscript';
  return '';
}

function superscript(char: string) {
  return '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻'['0123456789+-−'.indexOf(char)];
}

async function pageText(page: PDFPageProxy, remaining: number) {
  const chunks: ReadableStream<TextContent> = page.streamTextContent();
  let text = '';
  let previous: TextItem | undefined;
  let raised = false;
  // On a limit error, let document teardown stop PDF.js. Cancelling here races queued text chunks.
  for await (const chunk of chunks.values({ preventCancel: true })) {
    for (const item of chunk.items) {
      if (!('str' in item)) continue;
      const join = joinType(previous, item, raised);
      raised = join === 'superscript';
      text += raised ? item.str.replace(/./g, superscript) : join + item.str;
      previous = item;
      if (text.length > remaining) {
        throw new PdfInputError('PDFs can contain up to 32,768 characters of selectable text. Try fewer pages.');
      }
    }
  }
  return text.trim();
}

function preferPng(canvas: Canvas) {
  const { width, height } = canvas;
  if (width < 2) return true;
  const ctx = canvas.getContext('2d');
  const pairs = (width - 1) * Math.ceil(height / 8);
  let matches = 0, remaining = pairs;
  for (let y = 0; y < height; y += 8) {
    const { data } = ctx.getImageData(0, y, width, 1);
    const pixels = new Uint32Array(data.buffer, data.byteOffset, width);
    for (let x = 1; x < width; x++) {
      if (pixels[x] === pixels[x - 1]) matches++;
    }
    // Stop once the remaining rows cannot change the decision.
    remaining -= width - 1;
    if (matches / pairs >= minMatchingNeighbours) return true;
    if ((matches + remaining) / pairs < minMatchingNeighbours) break;
  }
  return false;
}

function pngChunk(type: string, data: Buffer = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

// The canvas encoder always writes four channels. For a gray document we
// can store the same pixels as plain 8-bit PNG scanlines with no row filter.
function grayscalePng(canvas: Canvas) {
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d');
  const rows = Buffer.alloc((width + 1) * height);
  // Batch native readbacks, keeping each RGBA copy at or below 384 KiB.
  const band = 64;
  for (let y = 0, p = 0; y < height; y += band) {
    const { data } = ctx.getImageData(0, y, width, Math.min(band, height - y));
    for (let i = 0; i < data.length;) {
      p++; // Leave the filter byte at zero.
      for (let x = 0; x < width; x++, i += 4) {
        const gray = data[i];
        if (gray !== data[i + 1] || gray !== data[i + 2] || data[i + 3] !== 255) return;
        rows[p++] = gray;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header), pngChunk('sRGB', Buffer.of(0)),
    pngChunk('IDAT', deflateSync(rows, { level: 4 })), pngChunk('IEND')]);
}

function encodePng(canvas: Canvas) {
  const gray = grayscalePng(canvas);
  // Some repeating patterns compress better with the native encoder's adaptive filters.
  if (gray && 4 * Math.ceil(gray.length / 3) <= maxEncodedDocumentBytes / maxPages) return gray;
  const color = canvas.toBuffer('image/png');
  return gray && gray.length < color.length ? gray : color;
}

async function renderPage(page: PDFPageProxy): Promise<Extract<PdfPart, { type: 'image' }>> {
  const { width, height } = page.getViewport({ scale: 1 });
  if (![width, height].every(dimension => Number.isFinite(dimension) && dimension > 0)) {
    throw new PdfInputError('The PDF contains a page with invalid dimensions.');
  }
  const viewport = page.getViewport({ scale: maxPageEdge / Math.max(width, height) });
  const canvas = createCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
  // PDF.js types describe the browser canvas. The Node build uses this same native canvas implementation.
  await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
  const png = preferPng(canvas) ? encodePng(canvas) : undefined;
  const keepPng = png !== undefined && png.length <= maxPngBytes;
  const mimeType = keepPng ? 'image/png' : 'image/jpeg';
  const bytes = keepPng ? png : canvas.encodeSync('jpeg', 85);
  if (4 * Math.ceil(bytes.length / 3) > maxEncodedPageBytes) {
    throw new PdfInputError('A rendered PDF page exceeds 3 MiB of encoded image data. Try a smaller page.');
  }
  return { type: 'image', mimeType, data: bytes.toString('base64') };
}

async function convert(path: string, vision: boolean) {
  // PDF.js can complete render() after omitting an image. The Node build reports
  // that loss only via a warning. This one-document process has a dedicated console.
  let imageOmitted = false;
  console.warn = message => {
    if (/Image exceeded maximum allowed size|Unable to decode image|Image dimensions are missing|getOperatorList - ignoring (?:XObject|errors)/i.test(String(message))) {
      imageOmitted = true;
    }
  };
  const loading = getDocument({
    url: pathToFileURL(path).href, verbosity: VerbosityLevel.WARNINGS,
    maxImageSize: 24_000_000, canvasMaxAreaInBytes: 64 * 1024 * 1024,
    standardFontDataUrl: resources + '/standard_fonts/', cMapUrl: resources + '/cmaps/',
    wasmUrl: resources + '/wasm/', useWorkerFetch: false
  });
  try {
    const document = await loading.promise;
    if (document.numPages > maxPages) throw new PdfInputError('PDFs can have up to 12 pages. Try fewer pages.');
    const labels = await document.getPageLabels();
    let characters = 0, imageBytes = 0, textPages = 0;
    const parts: PdfPart[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const text = await pageText(page, maxText - characters);
      characters += text.length;
      if (text) textPages++;
      // PDF viewers can show a different page identifier, such as iv or A-7.
      const label = labels?.[number - 1];
      const note = label && label.length <= 64 && label !== String(number) && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(label)
        ? ` (label ${JSON.stringify(label)})` : '';
      parts.push({ type: 'text', text: `Page ${number}${note}\n${text || '[No selectable text on this page.]'}` });
      if (vision) {
        const image = await renderPage(page);
        if (imageOmitted) {
          throw new PdfInputError('A PDF image exceeds 24 megapixels or could not be decoded. Try a smaller or simpler PDF.');
        }
        imageBytes += image.data.length;
        if (imageBytes > maxEncodedDocumentBytes) {
          throw new PdfInputError('The rendered PDF pages exceed 6 MiB of encoded image data. Try fewer pages.');
        }
        parts.push(image);
      }
      page.cleanup();
    }
    if (!vision && !textPages) {
      throw new PdfInputError('This PDF has no selectable text. Choose an image-capable model to read its pages.');
    }
    let mode = vision ? 'Page text and images' : 'Page text only';
    if (!textPages) mode = 'Page images only';
    else if (textPages < document.numPages) {
      mode = (vision ? 'Page images · ' : '') + `Text from ${textPages} of ${document.numPages} pages`;
    }
    return { parts, mode };
  } finally {
    // The parent terminates this single-document worker after IPC. A stopped text stream can block teardown.
    void loading.destroy().catch(() => {});
  }
}

let result: PdfResult;
try {
  result = await convert(process.argv[2], process.argv[3] === 'vision');
} catch (error) {
  let message = 'This PDF could not be read. Check that it opens and try a smaller or simpler PDF.';
  if (error instanceof PasswordException) message = 'This PDF requires a password. Upload an unlocked copy.';
  if (error instanceof PdfInputError) message = error.message;
  result = { error: message };
}
process.send!(result, () => process.disconnect?.());
