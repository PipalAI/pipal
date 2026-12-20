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

// An edit can quote both the entire input and output. JSON control escapes
// use up to six bytes per source byte. Allow room for paths and batch metadata.
const editLimit = 2 * 6 * limit + 64 * 1024;
async function request(input) {
  let size = 0;
  if (input) size = Buffer.byteLength(JSON.stringify(input));
  else {
    const chunks = [];
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > editLimit) throw new Error('The project file request is too large.');
      chunks.push(chunk);
    }
    input = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  }
  const { path, content, edits } = input;
  if (size > (edits || content !== undefined ? editLimit : 2 * limit)) throw new Error('The project file request is too large.');
  if (typeof path !== 'string' || !['string', 'undefined'].includes(typeof content)) throw new Error('Invalid project file request.');
  if (edits !== undefined && (content !== undefined || !Array.isArray(edits) || !edits.length ||
    edits.some(e => typeof e?.oldText !== 'string' || typeof e.newText !== 'string'))) throw new Error('Invalid project edits.');
  return { path, content, edits };
}

// Every range refers to the original file. Reject an ambiguous batch before staging a write.
function editFile(bytes, edits) {
  let original;
  try { original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error('Binary or non-UTF-8 data. Use a UTF-8 text file.'); }
  if (bytes.includes(0)) throw new Error('Binary or non-UTF-8 data. Use a UTF-8 text file.');
  const crlf = original.includes('\r');
  if (crlf && /\r(?!\n)|(?<!\r)\n/.test(original)) {
    throw new Error('Mixed line endings or standalone CR. Use a byte-preserving edit in bash.');
  }
  const literal = value => {
    if (/[\0\p{Cs}]|\r(?!\n)/u.test(value)) throw new Error('Use complete Unicode text, no NUL and only LF or CRLF newlines.');
    return crlf ? value.replace(/(?<!\r)\n/g, '\r\n') : value.replaceAll('\r\n', '\n');
  };
  const start = original.startsWith('\uFEFF') ? 1 : 0;
  const matches = edits.map(({ oldText, newText }, i) => {
    const text = literal(oldText);
    if (!text) throw new Error('edits['+i+'].oldText must not be empty.');
    const index = original.indexOf(text, start);
    if (index < 0) {
      // A near match can guide the next read, never a write.
      const key = s => s.replace(/[^\p{L}\p{N}\n]+/gu, '');
      const want = key(text);
      const content = want.trim() ? key(original) : '';
      const at = content ? content.indexOf(want) : -1;
      let line = 1;
      for (let j = 0; j < at; j++) if (content[j] === '\n') line++;
      const hint = at < 0 ? '' : ' Possible match at line ' + line + '.';
      throw new Error('No changes made. edits['+i+'].oldText must match exactly including whitespace.' + hint + ' Read the file and retry.');
    }
    if (original.indexOf(text, index + 1) !== -1) throw new Error('edits['+i+'].oldText must be unique. Include more context.');
    return { index, end: index + text.length, replacement: literal(newText) };
  });
  let cursor = 0, result = '';
  for (const { index, end, replacement } of matches.sort((a, b) => a.index - b.index)) {
    if (index < cursor) throw new Error('Edits overlap. Combine them in a single replacement.');
    result += original.slice(cursor, index) + replacement;
    cursor = end;
  }
  result += original.slice(cursor);
  if (result === original) throw new Error('The edits made no changes.');
  return Buffer.from(result);
}

function unchanged(before, after) {
  return after && before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs && before.size === after.size;
}

async function read(target) {
  requireRegularFile(await lstat(target));
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    requireRegularFile(info);
    if (info.size > limit) throw new Error('This file exceeds the 512 KiB file-tool limit. Use bash to read a range.');
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size || !unchanged(info, await file.stat())) throw new Error('Project file changed during the read.');
    return { bytes: bytes.subarray(0, info.size), info };
  } finally { await file.close(); }
}

async function perform(input) {
  const { path, content, edits } = await request(input);
  const target = await projectFile(path, content !== undefined);
  let bytes, original;
  if (content === undefined) {
    const file = await read(target);
    if (!edits) {
      console.log(JSON.stringify({ data: file.bytes.toString('base64'), size: file.info.size, mtimeMs: file.info.mtimeMs }));
      return;
    }
    original = file.info;
    bytes = editFile(file.bytes, edits);
  } else bytes = Buffer.from(content);

  if (bytes.length > limit) throw new Error('The file exceeds the 512 KiB write limit. Use bash for larger files.');
  const stage = await mkdtemp('.pipal-write-');
  try {
    const file = join(stage, 'file');
    await writeFile(file, bytes, { mode: 0o600 });
    // For edits, do all staging before the last check on the original.
    if (original) await chmod(file, original.mode & 0o777);
    const previous = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (original && !unchanged(original, previous)) throw new Error('The file changed during the edit. Read it and retry.');
    if (previous) {
      requireRegularFile(previous);
      if (!original) await chmod(file, previous.mode & 0o777);
    }
    await rename(file, target);
  } finally { await rm(stage, { recursive: true, force: true }); }
  console.log('{}');
}

export async function runProjectFile(input) {
  try { await perform(input); }
  catch (error) {
    console.log(JSON.stringify(error.code === 'ENOENT' ? { error: 'Project file not found.', code: 'not_found' } : { error: error.message }));
  }
}

// Older Node versions in Docker and on SSH may lack import.meta.main.
if (import.meta.main !== false) await runProjectFile();
