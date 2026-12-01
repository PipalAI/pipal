import { posix } from 'node:path';
import { defineExtension, defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { err, FileError, LineScanner, ok, type BinaryReader, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { artifactId, publishProjectFile } from '@pipal/core/web-artifacts';
import { photonImages } from './uploads.ts';
import { projectCodingName } from './extension-names.ts';

export { projectCodingName };
type Context = Parameters<ExecutionEnv['fileInfo']>[1];
type ProjectFile = { data: Uint8Array; size: number; mtimeMs: number };
type Workspace = {
  root?(ctx: Context): string;
  exclusive<T>(ctx: Context, operation: () => Promise<T>): Promise<T>;
  file(path: string, ctx: Context, content?: string): Promise<{ stdout: string; stderr: string }>;
};
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const reader = createReadTool({
  images: {
    async prepare(bytes, mimeType, limits) {
      // Pi transfers a slice to the worker. Buffer.slice() would retain the pooled backing store.
      const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return (await photonImages()).prepare(view, mimeType, limits);
    }
  }
});
const editingTools: readonly ToolRegistration[] = [
  { ...reader, description: reader.description + ' Files come from the selected project, up to 512 KiB each.', replay: 'safe' },
  { ...createEditTool(), replay: 'unsafe' },
  { ...createWriteTool(), replay: 'unsafe' }
];

const publishFileDefinition = {
  name: 'publish_file',
  description: 'Attach an exact copy of a file from the selected project to this chat for download. Supply a project-relative path to a regular file up to 512 KiB. To update a published file, set revises to its previous artifact ID.',
  parameters: obj({ path: str({ minLength: 1, maxLength: 4096 }), revises: opt(artifactId) }),
  replay: 'safe'
} as const;

export const projectFileTools = [...editingTools, publishFileDefinition];

export function projectCoding({ exclusive, file, root }: Workspace) {
  async function request(path: string, ctx: Context, content?: string) {
    const { stdout, stderr } = await file(path, ctx, content);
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
  function wrap(tool: ToolRegistration): ToolRegistration {
    return {
      ...tool,
      async execute(args, api, context) {
        return exclusive(context, async () => {
          // Pi's file tools get only the selected project's file operations. A call reads each path at most once.
          const files = new Map<string, Promise<ProjectFile>>();
          const load = (path: string, ctx: Context) => {
            const file = files.get(path) ?? read(path, ctx);
            files.set(path, file);
            return file;
          };
          const info = (path: string, { size, mtimeMs }: ProjectFile) => ({ name: posix.basename(path), path, kind: 'file' as const, size, mtimeMs });
          const env = {
            id: 'pipal.project',
            // The worker rejects symlink components. Lexical paths are the file queue's keys.
            async canonicalPath(path) { return ok(posix.resolve(root?.(context) ?? '/workspace', path)); },
            async absolutePath(path) { return ok(posix.resolve(root?.(context) ?? '/workspace', path)); },
            async exists(path, ctx) {
              return ok(await load(path, ctx).then(() => true, error => {
                if (error instanceof FileError && error.code === 'not_found') return false;
                throw error;
              }));
            },
            async fileInfo(path, ctx) { return ok(info(path, await load(path, ctx))); },
            // Pi's read gets the file's bytes, so it reports truncation, continuation offsets and images as it does on a host.
            async openBinaryReader(path, _options, ctx) {
              const file = await load(path, ctx);
              return ok({
                async info() { return ok(info(path, file)); },
                async read(offset, length) { return ok(file.data.subarray(offset, offset + length)); },
                async scanLines({ startLine, endLine }) {
                  const scanner = new LineScanner(startLine, endLine);
                  scanner.push(file.data);
                  return ok(scanner.finish());
                },
                async close() {}
              } satisfies BinaryReader);
            },
            async readTextFile(path, ctx) {
              const { data } = await load(path, ctx);
              let text = '\0';
              try { text = utf8.decode(data); } catch {}
              if (text.includes('\0')) throw new Error('Use a UTF-8 text file.');
              return ok(text);
            },
            async writeFile(path, content, ctx) {
              if (typeof content !== 'string') return err(new FileError('invalid', 'Use UTF-8 text.'));
              if (Buffer.byteLength(content) > 512 * 1024) throw new Error('The file exceeds the 512 KiB write limit. Use bash for larger files.');
              files.delete(path);
              await request(path, ctx, Buffer.from(content).toString('base64'));
              return ok(undefined);
            }
          } satisfies Partial<ExecutionEnv>;
          return tool.execute(args, Object.create(api, { env: { value: env } }) as ToolExecutionApi, context);
        });
      }
    };
  }
  return defineExtension({
    name: projectCodingName,
    tools: [...editingTools.map(wrap), defineTool({
      ...publishFileDefinition,
      execute({ path, revises }, api, ctx) {
        const name = posix.basename(path);
        if (!path.isWellFormed() || posix.isAbsolute(path) || path.split('/').includes('..') || !name || name === '.' || /[\\\p{Cc}\p{Cf}]/u.test(name)) {
          throw new Error('Choose a relative path inside the selected project with a printable filename.');
        }
        return publishProjectFile(api, ctx, name, () => exclusive(ctx, async () => (await read(path, ctx)).data), revises);
      }
    })]
  });
}
