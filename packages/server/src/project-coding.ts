import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import { defineExtension, defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { FileError, ok, startsWithBom, type BinaryReader, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { createEditTool, createReadTool, createWriteTool, type EditToolInput } from '@earendil-works/pi-durable/tools';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { artifactId, publishProjectFile } from '@pipal/core/web-artifacts';
import { projectCodingName } from './extension-names.ts';
import { images } from './images.ts';
import { projectReadParameters } from './project-tool-definitions.ts';

type ProjectFile = { data: Buffer; size: number; mtimeMs: number };
type Change = { edits: EditToolInput['edits'] } | { content: string };
type Workspace = {
  root?(ctx: Context): string;
  file(path: string, ctx: Context, change?: Change): Promise<{ stdout: string; stderr: string }>;
};

// The worker returns the whole file. Valid UTF-8 byte ranges already have their decoded sizes.
function scanLines(data: Buffer, startLine: number, endLine = Infinity) {
  if (data.includes(0) || !isUtf8(data)) throw new Error('Binary or non-UTF-8 data. Use a UTF-8 text file.');
  let newlines = 0, start = startLine ? data.length : 0, end = data.length;
  let firstLineEnd = end, lastLineStart = 0;
  for (let i = data.indexOf(10); i >= 0 && i < data.length; i++) {
    if (data[i] !== 10) continue;
    if (newlines === startLine) firstLineEnd = i;
    newlines++;
    if (newlines === startLine) start = i + 1;
    if (newlines === endLine) end = i;
    if (newlines < endLine) lastLineStart = i + 1;
  }
  const from = start === 0 && startsWithBom(data) ? 3 : start;
  return { newlines, start, end, firstLineEnd, lastLineStart: Math.max(start, lastLineStart),
    selectedBytes: end - from, firstLineBytes: firstLineEnd - from };
}

const reader = {
  ...createReadTool({ images }), parameters: projectReadParameters, replay: 'safe' as const,
  description: 'Read text or an image (jpg, png, gif, webp, bmp) from the selected project, up to 512 KiB per file. Text pages stop at 2,000 lines or 50 KiB. Continue at the reported offset.'
};
const edit = { ...createEditTool(), replay: 'unsafe' as const };
const write = { ...createWriteTool(), replay: 'unsafe' as const };

const publishFileDefinition = {
  name: 'publish_file',
  description: 'Attach an exact copy of a file from the selected project to this chat for download. Supply a project-relative path to a regular file up to 512 KiB. To update a published file, set revises to its previous artifact ID.',
  parameters: obj({ path: str({ minLength: 1, maxLength: 4096 }), revises: opt(artifactId) }),
  replay: 'safe'
} as const;

export const projectFileTools = [reader, edit, write, publishFileDefinition];

export function projectCoding({ file, root }: Workspace) {
  async function request(path: string, ctx: Context, change?: Change) {
    if (!path.trim() || path.includes('\0') || !path.isWellFormed()) throw new Error('Supply a valid project file path.');
    if (Buffer.byteLength(path) > 4096) throw new Error('Use a project path up to 4 KiB.');
    const { stdout, stderr } = await file(path, ctx, change);
    let result;
    try { result = JSON.parse(stdout); }
    catch { throw new Error(`The project file worker returned no result: ${stderr.trim().slice(0, 1000) || 'no error output'}`); }
    if (typeof result.error === 'string') throw result.code === 'not_found' ? new FileError('not_found', result.error) : new Error(result.error);
    return result;
  }
  async function read(path: string, ctx: Context): Promise<ProjectFile> {
    const { data, size, mtimeMs } = await request(path, ctx);
    return { data: Buffer.from(data, 'base64'), size, mtimeMs };
  }
  // Pi looks for alternate spellings when a file is missing. Try the literal path first.
  async function readFile(args: { path: string; offset?: number; limit?: number }, api: ToolExecutionApi, ctx: Context) {
    const files = new Map<string, Promise<ProjectFile>>();
    const load = (path: string) => {
      const file = files.get(path) ?? read(path, ctx);
      files.set(path, file);
      return file;
    };
    const env = {
      id: 'pipal.project',
      absolutePath: async () => ok(posix.resolve(root?.(ctx) ?? '/workspace', args.path)),
      async exists(path) {
        return ok(await load(path).then(() => true, error => {
          if (error instanceof FileError && error.code === 'not_found') return false;
          throw error;
        }));
      },
      async openBinaryReader(path) {
        const { data, size, mtimeMs } = await load(path);
        return ok({
          async info() { return ok({ name: posix.basename(path), path, kind: 'file', size, mtimeMs }); },
          async read(offset, length) { return ok(data.subarray(offset, offset + length)); },
          async scanLines({ startLine, endLine }) { return ok(scanLines(data, startLine, endLine)); },
          async close() {}
        } satisfies BinaryReader);
      }
    } satisfies Partial<ExecutionEnv>;
    return reader.execute(args, Object.create(api, { env: { value: env } }) as ToolExecutionApi, ctx);
  }
  return defineExtension({
    name: projectCodingName,
    tools: [defineTool({
      ...reader,
      execute: readFile
    }), defineTool({
      ...edit,
      async execute({ path, edits }, _api, ctx) {
        if (!edits.length) throw new Error('Supply at least one replacement.');
        // Pi's schema permits extra properties. Keep only the replacements on the wire.
        const changes = edits.map(({ oldText, newText }) => ({ oldText, newText }));
        await request(path, ctx, { edits: changes });
        return { output: [{ type: 'text', text: 'Successfully replaced ' + edits.length + ' block(s) in ' + path + '.' }] };
      }
    }), defineTool({
      ...write,
      async execute({ path, content }, _api, ctx) {
        if (!content.isWellFormed() || content.includes('\0')) throw new Error('Use UTF-8 text without NUL.');
        if (Buffer.byteLength(content) > 512 * 1024) throw new Error('The file exceeds the 512 KiB write limit. Use bash for larger files.');
        await request(path, ctx, { content });
        return { output: [{ type: 'text', text: 'Successfully wrote to ' + path }] };
      }
    }), defineTool({
      ...publishFileDefinition,
      execute({ path, revises }, api, ctx) {
        const name = posix.basename(path);
        if (!path.isWellFormed() || posix.isAbsolute(path) || path.split('/').includes('..') || !name || name === '.' || /[\\\p{Cc}\p{Cf}]/u.test(name)) {
          throw new Error('Choose a relative path inside the selected project with a printable filename.');
        }
        return publishProjectFile(api, ctx, name, async () => (await read(path, ctx)).data, revises);
      }
    })]
  });
}
