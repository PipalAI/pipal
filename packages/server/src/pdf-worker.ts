import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createCanvas, type Canvas } from '@napi-rs/canvas';
import { getDocument, PasswordException, VerbosityLevel, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextContent } from 'pdfjs-dist/types/src/display/api.js';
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

async function pageText(page: PDFPageProxy, remaining: number) {
  const chunks: ReadableStream<TextContent> = page.streamTextContent();
  let text = '', separator = '';
  for await (const chunk of chunks) {
    for (const item of chunk.items) {
      if (!('str' in item)) continue;
      text += separator + item.str;
      separator = item.hasEOL ? '\n' : ' ';
      if (text.length > remaining) {
        throw new PdfInputError('PDFs can contain up to 32,768 characters of selectable text. Try fewer pages.');
      }
    }
  }
  return text.trim();
}

function matchingNeighbours(canvas: Canvas) {
  const { width, height } = canvas;
  if (width < 2) return 1;
  const ctx = canvas.getContext('2d');
  let matches = 0;
  for (let y = 0; y < height; y += 8) {
    const { data } = ctx.getImageData(0, y, width, 1);
    const pixels = new Uint32Array(data.buffer, data.byteOffset, width);
    for (let x = 1; x < width; x++) {
      if (pixels[x] === pixels[x - 1]) matches++;
    }
  }
  return matches / ((width - 1) * Math.ceil(height / 8));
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
  const png = matchingNeighbours(canvas) >= minMatchingNeighbours ? canvas.toBuffer('image/png') : undefined;
  const keepPng = png !== undefined && png.length <= maxPngBytes;
  const mimeType = keepPng ? 'image/png' : 'image/jpeg';
  const bytes = keepPng ? png : canvas.encodeSync('jpeg', 85);
  if (4 * Math.ceil(bytes.length / 3) > maxEncodedPageBytes) {
    throw new PdfInputError('A rendered PDF page exceeds 3 MiB of encoded image data. Try a smaller page.');
  }
  return { type: 'image', mimeType, data: bytes.toString('base64') };
}

async function convert(path: string, vision: boolean): Promise<PdfPart[]> {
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
    let characters = 0, imageBytes = 0;
    const parts: PdfPart[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const text = await pageText(page, maxText - characters);
      characters += text.length;
      parts.push({ type: 'text', text: `Page ${number}\n${text || '[No selectable text on this page.]'}` });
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
    if (!vision && !characters) {
      throw new PdfInputError('This PDF has no selectable text. Choose an image-capable model to read its pages.');
    }
    return parts;
  } finally {
    await loading.destroy();
  }
}

let result: PdfResult;
try {
  result = { parts: await convert(process.argv[2], process.argv[3] === 'vision') };
} catch (error) {
  let message = 'This PDF could not be read. Check that it opens and try a smaller or simpler PDF.';
  if (error instanceof PasswordException) message = 'This PDF requires a password. Upload an unlocked copy.';
  if (error instanceof PdfInputError) message = error.message;
  result = { error: message };
}
process.send!(result, () => process.disconnect?.());
