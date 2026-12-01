import { posix } from 'node:path';
import { defineExtension, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { err, FileError, LineScanner, ok, type BinaryReader, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { photonImages } from './uploads.ts';
import { projectCodingName } from './extension-names.ts';

export { projectCodingName };
type Context = Parameters<ExecutionEnv['fileInfo']>[1];
type ProjectFile = { data: Uint8Array; size: number; mtimeMs: number };
type Workspace = {
  root?(ctx: Context): string;
  exclusive<T>(ctx: Context, operation: () => Promise<T>): Promise<T>;
  read(path: string, ctx: Context): Promise<ProjectFile>;
  write(path: string, content: string, ctx: Context): Promise<void>;
};
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function projectCoding({ exclusive, read, write, root }: Workspace) {
  function wrap<T extends object>(tool: ToolRegistration<T>, replay: 'safe' | 'unsafe'): ToolRegistration<T> {
    return {
      ...tool,
      replay,
      async execute(args, api, context) {
        return exclusive(context, async () => {
          // Pi's file tools get only the container-backed operations they use. A call reads each path at most once.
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
              files.delete(path);
              await write(path, content, ctx);
              return ok(undefined);
            }
          } satisfies Partial<ExecutionEnv>;
          return tool.execute(args, Object.create(api, { env: { value: env } }) as ToolExecutionApi, context);
        });
      }
    };
  }
  const reader = createReadTool({
    images: {
      async prepare(bytes, mimeType, limits) {
        // Pi transfers a slice to the worker. Buffer.slice() would retain the pooled backing store.
        const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return (await photonImages()).prepare(view, mimeType, limits);
      }
    }
  });
  return defineExtension({
    name: projectCodingName,
    tools: [
      wrap({ ...reader, description: `${reader.description} ${root ? 'Files come from the selected development project' : 'Files come from the isolated project at /workspace'}, up to 512 KiB each.` }, 'safe'),
      wrap(createEditTool(), 'unsafe'),
      wrap(createWriteTool(), 'unsafe')
    ]
  });
}
