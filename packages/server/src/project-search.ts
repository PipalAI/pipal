// This process handles both the potentially costly user glob and ripgrep's match records.
// Its parent enforces the deadline for the entire process group.
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { posix, relative, sep } from 'node:path';

const [mode, target, base, storage, pattern, glob, ...exclusions] = process.argv.slice(2);
const perFile = 50;
const args = mode === 'find' ? ['--files', '--null'] : ['--json', '--no-mmap', '--max-filesize', '2M', '--max-count', String(perFile + 1), '-e', pattern];
// rg types honor ignore files, but match case even when Node globs do not.
const extension = /^(?:\*\*\/)?(\*\.\w+)$/.exec(glob);
if (extension && !posix.matchesGlob('x.TS', '*.ts')) args.push('--type-add', 'pipal:' + extension[1], '--type', 'pipal');
const rg = spawn('rg', ['--no-config', '--color', 'never', '--path-separator', '/', ...args, ...exclusions, '--', target === '-' ? './-' : target], {
  stdio: ['ignore', 'pipe', 'inherit']
});
rg.once('error', (error: NodeJS.ErrnoException) => {
  console.error(error.code === 'ENOENT' ? 'Install ripgrep (rg) on the Pipal server to use this tool.' : 'Project search failed.');
});
const matchPath = glob.includes('/');
const fileGlob = glob.replace(/^\.\//, '');
function matches(file: string) {
  // Ignore files can re-include hidden paths. Storage and the reader's visibility rules always win.
  const path = file.replace(/^\.\//, '');
  const parts = path.split('/');
  const privatePath = parts.some((part, index) => part.startsWith('.') && !(part === '.gitignore' && index === parts.length - 1));
  if (privatePath || path === storage || path.startsWith(storage + '/')) return false;
  if (glob) {
    const name = matchPath ? relative(base, file).split(sep).join('/') : posix.basename(file);
    if (!posix.matchesGlob(name, fileGlob)) return false;
  }
  const info = lstatSync(file, { throwIfNoEntry: false });
  return info?.isFile() === true && info.nlink === 1;
}

// ripgrep reports byte offsets. Keep the first match and avoid cutting through UTF-8 characters.
function excerpt(line: string, match = { start: 0, end: 0 }) {
  const text = line.replace(/\r?\n$/, '');
  if (Buffer.byteLength(text) <= 300) return text;
  const bytes = Buffer.from(text);
  let start = Math.max(0, match.start - 80, Math.min(match.start, match.end - 300));
  while ((bytes[start] & 0xc0) === 0x80) start++;
  let end = Math.min(start + 300, bytes.length);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return (start ? '…' : '') + bytes.toString('utf8', start, end) + (end < bytes.length ? '…' : '');
}

const exited = new Promise<number | null>(resolve => rg.once('close', resolve));
rg.stdout.setEncoding('utf8');
let pending = '', last = '', count = 0, include = false;
const lines: string[] = [];
// A single dense line can generate millions of submatches in ripgrep's JSON.
const maxRecord = 3 * 1024 * 1024;
function emit(line: string) {
  if (++count > 200) return rg.kill();
  const row = line.replace(/^\.\//, '') + '\n';
  // Reserve the last row for the notice only if there really is another result.
  if (count === 200) last = row;
  else process.stdout.write(row);
}
for await (const chunk of rg.stdout) {
  const records: string[] = chunk.split(mode === 'find' ? '\0' : '\n');
  records[0] = pending.length > maxRecord ? pending : pending + records[0];
  pending = records.pop()!;
  for (const record of records) {
    if (count > 200) break;
    if (mode === 'find') {
      if (matches(record)) emit(record);
      continue;
    }
    if (record.length > maxRecord) {
      if (include) lines.push(': [Oversized match omitted. Narrow the pattern.]');
      continue;
    }
    // Only the end record tells us whether ripgrep detected binary content.
    const { type, data } = JSON.parse(record);
    if (type === 'begin') {
      include = typeof data.path.text === 'string' && matches(data.path.text);
      lines.length = 0;
    } else if (include && type === 'match') {
      const text = typeof data.lines.text === 'string' ? excerpt(data.lines.text, data.submatches[0]) : '[Non-UTF-8 match omitted.]';
      lines.push(':' + data.line_number + ':' + text);
    } else if (include && type === 'end') {
      if (data.binary_offset != null) emit(data.path.text + ': [Binary content omitted.]');
      else {
        if (lines.length > perFile) lines[perFile] = ': [More than ' + perFile + ' matching lines. Narrow the pattern.]';
        for (const line of lines) {
          if (count > 200) break;
          emit(data.path.text + line);
        }
      }
    }
  }
}
const code = await exited;
if (count === 200) process.stdout.write(last);
if (count > 200) console.log('Search results truncated after 199 entries. Narrow the path or pattern.');
else if (code !== 0 && code !== 1) process.exitCode = 2;
else if (!count) console.log(mode === 'grep' ? 'No matches in searched text.' : 'No matches.');
