import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

const limit = 512 * 1024;
const root = process.cwd();

async function projectFile(path) {
  const target = resolve(root, path);
  const parts = relative(root, target).split(sep);
  if (!path.trim() || path.includes('\0') || !parts[0] || parts[0] === '..' || parts.some(part => part === '.git')) {
    throw new Error('Choose a file inside the project, outside .git.');
  }
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const info = await lstat(current).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) break;
    const valid = index === parts.length - 1 ? info.isFile() && info.nlink === 1 : info.isDirectory();
    if (!valid) throw new Error('Use a regular project file without symbolic or hard links.');
  }
  return target;
}

// The request arrives on stdin as JSON: a project-relative path, plus base64 content for a write.
async function request() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 2 * limit) throw new Error('The project file request is too large.');
    chunks.push(chunk);
  }
  const { path, content } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof path !== 'string' || !['string', 'undefined'].includes(typeof content)) throw new Error('Invalid project file request.');
  return { path, content };
}

try {
  const { path, content } = await request();
  const target = await projectFile(path);
  if (content === undefined) {
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { size, mtimeMs } = await file.stat();
      if (size > limit) throw new Error('This file exceeds the 512 KiB file-tool limit. Use bash to read a range.');
      const bytes = Buffer.alloc(size + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== size) throw new Error('Project file changed during the read.');
      console.log(JSON.stringify({ data: bytes.subarray(0, size).toString('base64'), size, mtimeMs }));
    } finally { await file.close(); }
  } else {
    const bytes = Buffer.from(content, 'base64');
    if (bytes.length > limit) throw new Error('The file exceeds the 512 KiB write limit. Use bash for larger files.');
    const parent = dirname(target);
    await mkdir(parent, { recursive: true });
    const stage = await mkdtemp(join(parent, '.pipal-write-'));
    try {
      const file = join(stage, 'file');
      await writeFile(file, bytes, { mode: 0o600 });
      const previous = await lstat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (previous) await chmod(file, previous.mode & 0o777);
      await rename(file, target);
    } finally { await rm(stage, { recursive: true, force: true }); }
    console.log('{}');
  }
} catch (error) {
  console.log(JSON.stringify(error.code === 'ENOENT' ? { error: 'Project file not found.', code: 'not_found' } : { error: error.message }));
}
