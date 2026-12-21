import { lstat, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { contains } from '@pipal/core/workspace';
import { FileError, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';

// Only these operations reach Pi's read tool. A future tool change cannot acquire writes or process execution.
export function codingEnvironment(cwd: string, dataDir: string) {
  const host = new NodeExecutionEnv({ cwd });
  // Keep paths from find and grep literal before Pi tries alternate spellings.
  const reader = (literal: string) => ({
    absolutePath: (_path, ctx) => host.absolutePath(literal, ctx),
    exists: async (path, ctx) => host.exists(await projectPath(path), ctx),
    openBinaryReader: async (path, _options, ctx) => host.openBinaryReader(await projectPath(path), { noFollow: true }, ctx)
  } satisfies Partial<ExecutionEnv>);

  // The project and its parent directories are controlled by the operator.
  async function projectPath(path: string) {
    const target = resolve(cwd, path);
    const denied = new FileError('permission_denied', 'Use a path inside the coding project, outside Pipal storage and private files.');
    if (!path.trim() || path.includes('\0') || !contains(cwd, target)) throw denied;
    let parent = cwd;
    const parts = relative(cwd, target).split(sep).filter(Boolean);
    for (const part of parts) {
      if ((part.startsWith('.') && part !== '.gitignore') || (process.platform === 'win32' && (part.includes(':') || /[ .]$/.test(part)))) throw denied;
      parent = join(parent, part);
      if (contains(dataDir, parent)) throw denied;
      const info = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info) continue;
      if (part === '.gitignore' && !info.isFile()) throw denied;
      if ((!info.isFile() && !info.isDirectory()) || (info.isFile() && info.nlink !== 1)) throw denied;
      const actual = await realpath(parent);
      if (!contains(cwd, actual) || contains(dataDir, actual)
          || relative(cwd, actual).split(sep).some(name => name.startsWith('.') && name !== '.gitignore')) throw denied;
    }
    return target;
  }
  return { cwd, dataDir, reader, projectPath, exec: host.exec.bind(host) };
}
export type CodingEnvironment = ReturnType<typeof codingEnvironment>;
