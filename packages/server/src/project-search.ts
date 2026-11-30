// This process handles both the potentially costly user glob and ripgrep's match records.
// Its parent enforces the deadline for the entire process group.
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { posix, relative, sep } from 'node:path';

const [mode, target, base, storage, pattern, glob, ...exclusions] = process.argv.slice(2);
const args = mode === 'find' ? ['--files', '--null'] : ['--json', '--max-filesize', '2M', '--max-count', '50', '-e', pattern];
const rg = spawn('rg', ['--no-config', '--color', 'never', '--path-separator', '/', ...args, ...exclusions, '--', target], {
  stdio: ['ignore', 'pipe', 'inherit']
});
rg.once('error', (error: NodeJS.ErrnoException) => {
  console.error(error.code === 'ENOENT' ? 'Install ripgrep (rg) on the Pipal server to use this tool.' : 'Project search failed.');
});
let count = 0, lastFile = '', include = false;
function matches(file: string) {
  if (file === lastFile) return include;
  lastFile = file;
  // Ignore files can re-include hidden paths. Storage and the reader's visibility rules always win.
  const path = file.replace(/^\.\//, '');
  const parts = path.split('/');
  const privatePath = parts.some((part, index) => part.startsWith('.') && !(part === '.gitignore' && index === parts.length - 1));
  const name = glob.includes('/') ? relative(base, file).split(sep).join('/') : posix.basename(file);
  const info = lstatSync(file, { throwIfNoEntry: false });
  include = info?.isFile() === true && info.nlink === 1 && !privatePath && !(path === storage || path.startsWith(storage + '/'))
    && (!glob || posix.matchesGlob(name, glob.replace(/^\.\//, '')));
  return include;
}

const exited = new Promise<number | null>(resolve => rg.once('close', resolve));
rg.stdout.setEncoding('utf8');
let pending = '';
for await (const chunk of rg.stdout) {
  const records: string[] = chunk.split(mode === 'find' ? '\0' : '\n');
  records[0] = pending + records[0];
  pending = records.pop()!;
  for (const record of records) {
    if (count > 200) break;
    let file = record, suffix = '';
    if (mode === 'grep') {
      const { type, data } = JSON.parse(record);
      if (type !== 'match' || typeof data.path.text !== 'string' || typeof data.lines.text !== 'string') continue;
      file = data.path.text;
      suffix = ':' + data.line_number + ':' + data.lines.text.trimEnd().slice(0, 300);
    }
    if (!matches(file)) continue;
    if (++count > 200) rg.kill();
    else process.stdout.write(file.replace(/^\.\//, '') + suffix + '\n');
  }
}
const code = await exited;
if (count > 200) console.log('Search results truncated at 200 matches.');
else if (code !== 0 && code !== 1) process.exitCode = 2;
else if (!count) console.log('No matches.');
