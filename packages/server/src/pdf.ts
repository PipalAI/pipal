import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const worker = new URL('../src/pdf-worker.ts', import.meta.url);
const codeReadPermissions = ['../src/pdf-worker.ts', '../package.json', '../node_modules', '../../../node_modules']
  .map(path => '--allow-fs-read=' + fileURLToPath(new URL(path, import.meta.url)));

export type PdfPart = { type: 'text'; text: string } | { type: 'image'; mimeType: 'image/png' | 'image/jpeg'; data: string };
type PreparedPdf = { parts: PdfPart[]; mode: string };
export type PdfResult = PreparedPdf | { error: string };

export function processPdf(path: string, vision: boolean): Promise<PreparedPdf> {
  // PDF.js parses synchronously in Node. A child process keeps the host responsive and
  // lets the deadline interrupt parsing, native rendering, and compressed input expansion.
  return new Promise((resolve, reject) => {
    const child = fork(worker, [path, vision ? 'vision' : 'text'], {
      env: {}, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      // The renderer needs its native canvas addon. Node permissions restrict JS filesystem and network access.
      execArgv: [
        '--max-old-space-size=256', '--permission', '--allow-addons', '--allow-worker',
        '--allow-fs-read=' + path, ...codeReadPermissions
      ]
    });
    const timer = setTimeout(() => {
      reject(new Error('PDF processing timed out. Try a smaller PDF.'));
      child.kill('SIGKILL');
    }, 20_000);
    const failed = () => {
      clearTimeout(timer);
      reject(new Error('The PDF could not be processed. Try a smaller or simpler PDF.'));
    };
    child.once('error', failed);
    child.once('exit', failed);
    child.once('message', (reply: PdfResult) => {
      clearTimeout(timer);
      if ('error' in reply) reject(new Error(reply.error));
      else resolve(reply);
      child.kill();
    });
  });
}
