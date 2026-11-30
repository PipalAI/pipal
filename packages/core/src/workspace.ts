import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { open, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';

export function contains(base: string, target: string) {
  const path = relative(base, target);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function hidden(path: string) {
  return path.split(sep === '\\' ? /[\\/]/ : '/').some(part => part !== '.' && part.startsWith('.'));
}

// A trusted operator supplies a dedicated directory of shareable files.
async function workspaceRoot(workspace: string, dataDir: string) {
  const [root, data, home] = await Promise.all([realpath(workspace), realpath(dataDir), realpath(homedir())]);
  if (!(await stat(root)).isDirectory() || hidden(root) || contains(root, home) || contains(data, root) || contains(root, data)) {
    throw new Error('Configure a dedicated workspace separate from Pipal storage and private directories');
  }
  return root;
}

async function workspacePath(root: string, path: string) {
  if (!path || path.includes('\0') || isAbsolute(path) || hidden(path)) throw new Error('Path outside allowed workspace');
  const target = await realpath(resolve(root, path));
  if (!contains(root, target) || hidden(relative(root, target))) throw new Error('Path outside allowed workspace');
  return target;
}

const maxBytes = 16384;
const decoder = new TextDecoder();

async function readTextBytes(root: string, path: string, buffer: Buffer) {
  try {
    const target = await workspacePath(root, path);
    await using handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw new Error('unsupported file');
    // Probe one byte beyond the limit in case the file grows after stat.
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const bytes = buffer.subarray(0, used);
    if (used > maxBytes || bytes.includes(0) || !isUtf8(bytes)) throw new Error('unsupported file');
    return bytes;
  } catch {
    throw new Error('Cannot read this workspace file (requires a readable UTF-8 file up to 16 KiB)');
  }
}

type WorkspaceItem = { path: string; type: 'directory' | 'file' } | { path: string; line: number; excerpt: string };

// Enumerate with opendir so even a directory with millions of entries costs bounded work.
async function discover(root: string, path: string, query: string | undefined, signal?: AbortSignal) {
  if (query !== undefined && (!query.trim() || query.length > 128 || /[\r\n\0]/.test(query))) {
    throw new Error('Use a single-line literal search of 1 to 128 characters.');
  }
  const directories = [path];
  const buffer = Buffer.alloc(maxBytes + 1);
  const items: WorkspaceItem[] = [];
  let visited = 0;
  let outputChars = 0;
  function append(item: WorkspaceItem) {
    outputChars += JSON.stringify(item).length + 1;
    if (items.length >= 50 || outputChars > 12000) return false;
    items.push(item);
    return true;
  }
  for (const directory of directories) {
    signal?.throwIfAborted();
    let handle;
    try { handle = await opendir(await workspacePath(root, directory)); }
    catch {
      if (directory === path) throw new Error('Cannot open this workspace directory.');
      continue;
    }
    for await (const entry of handle) {
      signal?.throwIfAborted();
      if (++visited > 512) return { items, truncated: true };
      if (entry.name.startsWith('.')) continue;
      const child = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (query !== undefined) directories.push(child);
        else if (!append({ path: child, type: 'directory' })) return { items, truncated: true };
        continue;
      }
      if (!entry.isFile()) continue;
      const bytes = await readTextBytes(root, child, buffer).catch(() => undefined);
      if (bytes === undefined) continue;
      if (query === undefined) {
        if (!append({ path: child, type: 'file' })) return { items, truncated: true };
        continue;
      }
      const text = decoder.decode(bytes);
      if (!text.includes(query)) continue;
      let line = 0;
      for (const value of text.split(/\r\n|\r|\n/)) {
        line++;
        const index = value.indexOf(query);
        if (index < 0) continue;
        const start = Math.max(0, index - 60);
        if (!append({ path: child, line, excerpt: value.slice(start, start + 240) })) return { items, truncated: true };
      }
    }
  }
  return { items, truncated: false };
}

export async function createWorkspaceExtension(workspace: string, dataDir: string) {
  const root = await workspaceRoot(workspace, dataDir);
  return defineExtension({
    name: 'pipal.workspace',
    tools: [
      defineTool({
        name: 'workspace_read',
        description: 'Read a UTF-8 file up to 16 KiB from the configured workspace, by relative path.',
        replay: 'safe',
        parameters: obj({ path: str() }),
        execute: async ({ path }) => ({
          output: [{ type: 'text', text: decoder.decode(await readTextBytes(root, path, Buffer.alloc(maxBytes + 1))) }]
        })
      }),
      defineTool({
        name: 'workspace_list',
        description: 'List immediate directories and readable text files at a relative workspace path. Defaults to the workspace root. Results are bounded and report truncation.',
        replay: 'safe',
        parameters: obj({ path: opt(str()) }),
        async execute({ path = '.' }, _api, ctx) {
          const result = await discover(root, path, undefined, ctx.abortSignal);
          return { output: [{ type: 'text', text: JSON.stringify(result) }] };
        }
      }),
      defineTool({
        name: 'workspace_search',
        description: 'Find case-sensitive literal text recursively under a relative workspace directory. Returns matching paths, 1-based line numbers and excerpts from readable files up to 16 KiB. Narrow the path if truncated.',
        replay: 'safe',
        parameters: obj({ query: str({ minLength: 1, maxLength: 128 }), path: opt(str()) }),
        async execute({ path = '.', query }, _api, ctx) {
          const result = await discover(root, path, query, ctx.abortSignal);
          return { output: [{ type: 'text', text: JSON.stringify(result) }] };
        }
      })
    ]
  });
}
