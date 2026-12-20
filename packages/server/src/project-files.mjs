import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

const limit = 512 * 1024;
const root = process.cwd();

async function projectFile(path, createParents = false) {
  const target = resolve(root, path);
  const parts = relative(root, target).split(sep);
  if (!path.trim() || path.includes('\0') || !parts[0] || parts[0] === '..' || parts.some(part => part.toLowerCase() === '.git')) {
    throw new Error('Choose a file inside the project, outside .git.');
  }
  // Each request has its own process. Pin each existing parent as its cwd
  // before resolving the next component, even if another process renames it.
  for (const part of parts.slice(0, -1)) {
    if (createParents) await mkdir(part).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(part);
    if (!info.isDirectory()) throw new Error('Use a regular project file without symbolic or hard links.');
    process.chdir(part);
    const pinned = await lstat('.');
    if (pinned.dev !== info.dev || pinned.ino !== info.ino) throw new Error('Project directory changed during the operation.');
  }
  return parts.at(-1);
}

function requireRegularFile(info) {
  if (!info.isFile() || info.nlink !== 1) throw new Error('Use a regular project file without symbolic or hard links.');
}

// Local reads and stdin share the same JSON byte limit and input checks.
async function request(input) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input ? [Buffer.from(JSON.stringify(input))] : process.stdin) {
    size += chunk.length;
    if (size > 2 * limit) throw new Error('The project file request is too large.');
    chunks.push(chunk);
  }
  const { path, content } = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  if (typeof path !== 'string' || !['string', 'undefined'].includes(typeof content)) throw new Error('Invalid project file request.');
  return { path, content };
}

async function perform(input) {
  const { path, content } = await request(input);
  if (content === undefined) {
    const target = await projectFile(path);
    requireRegularFile(await lstat(target));
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      requireRegularFile(info);
      const { size, mtimeMs } = info;
      if (size > limit) throw new Error('This file exceeds the 512 KiB file-tool limit. Use bash to read a range.');
      const bytes = Buffer.alloc(size + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const after = await file.stat();
      if (bytesRead !== size || after.ctimeMs !== info.ctimeMs || after.size !== size) throw new Error('Project file changed during the read.');
      console.log(JSON.stringify({ data: bytes.subarray(0, size).toString('base64'), size, mtimeMs }));
    } finally { await file.close(); }
  } else {
    const bytes = Buffer.from(content, 'base64');
    if (bytes.length > limit) throw new Error('The file exceeds the 512 KiB write limit. Use bash for larger files.');
    const target = await projectFile(path, true);
    const stage = await mkdtemp('.pipal-write-');
    try {
      const file = join(stage, 'file');
      await writeFile(file, bytes, { mode: 0o600 });
      const previous = await lstat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (previous) {
        requireRegularFile(previous);
        await chmod(file, previous.mode & 0o777);
      }
      await rename(file, target);
    } finally { await rm(stage, { recursive: true, force: true }); }
    console.log('{}');
  }
}

export async function runProjectFile(input) {
  try { await perform(input); }
  catch (error) {
    console.log(JSON.stringify(error.code === 'ENOENT' ? { error: 'Project file not found.', code: 'not_found' } : { error: error.message }));
  }
}

// Older Node versions in Docker and on SSH may lack import.meta.main.
if (import.meta.main !== false) await runProjectFile();
