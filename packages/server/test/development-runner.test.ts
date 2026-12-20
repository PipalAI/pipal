import { spawn } from 'node:child_process';
import { mkdir, mkdtempDisposable, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const supported = ['linux', 'darwin'].includes(process.platform) && !!process.getuid?.() && !!process.geteuid?.();
const test = it.skipIf(!supported);
const runner = fileURLToPath(new URL('../src/development-runner.mjs', import.meta.url));
const worker = await readFile(new URL('../src/project-files.mjs', import.meta.url), 'utf8');

async function invoke(directory: string, operation: 'bash' | 'file' | 'read' | 'change', cwd: string,
  race?: 'before-pin' | 'after-pin' | 'during-edit', path = 'marker', edits?: { oldText: string; newText: string }[]) {
  const info = await stat(directory, { bigint: true });
  const identity = ['test-machine', process.getuid!(), directory, String(info.dev), String(info.ino), String(info.birthtimeNs)].join(':');
  // Interpose only at the filesystem/child-process boundary to make replacement races deterministic.
  const hook = `
    import fs from 'node:fs/promises';
    import childProcess from 'node:child_process';
    import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const directory = ${JSON.stringify(directory)}, working = ${JSON.stringify(join(directory, cwd))};
    function replace(path) {
      renameSync(path, path + '-before');
      mkdirSync(working, { recursive: true });
      writeFileSync(join(working, 'marker'), 'replacement');
    }
    if (${JSON.stringify(race)} === 'before-pin') {
      const realpath = fs.realpath;
      let matches = 0;
      fs.realpath = async (...args) => {
        const result = await realpath(...args);
        if (args[0] === working && ++matches === (working === directory ? 2 : 1)) replace(directory);
        return result;
      };
    } else if (${JSON.stringify(race)} === 'during-edit') {
      const chmod = fs.chmod;
      fs.chmod = (...args) => {
        writeFileSync(join(working, 'marker'), 'saved elsewhere');
        return chmod(...args);
      };
    } else if (${JSON.stringify(race)} === 'after-pin') {
      if (${JSON.stringify(operation)} === 'read') {
        const lstat = fs.lstat;
        fs.lstat = (...args) => { replace(working); return lstat(...args); };
      } else {
        const spawn = childProcess.spawn;
        childProcess.spawn = (...args) => { replace(working); return spawn(...args); };
      }
    }
    syncBuiltinESMExports();
  `;
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), runner], { timeout: 5000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', fail);
    child.once('close', code => done({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ directory, identity, operation, cwd, worker, file: { path, edits, content: operation === 'read' ? 'write' : undefined },
      command: 'cat marker', user: userInfo().username, localMachineId: 'test-machine', timeout: 2 }) + '\n');
  });
}

for (const operation of ['bash', 'file', 'read'] as const) {
  const cwd = operation === 'bash' ? 'nested' : '.';
  for (const race of [undefined, 'before-pin', 'after-pin'] as const) {
    test(`${operation} ${race === 'before-pin' ? 'rejects a project replaced before pinning' : race === 'after-pin'
      ? 'uses the pinned directory when its path is replaced after validation' : 'uses the requested project directory'}`, async () => {
      await using temp = await mkdtempDisposable(join(tmpdir(), 'pipal-development-runner-'));
      const directory = join(await realpath(temp.path), 'project');
      await mkdir(join(directory, cwd), { recursive: true });
      await writeFile(join(directory, cwd, 'marker'), 'original');
      const result = await invoke(directory, operation, cwd, race);
      if (race === 'before-pin') {
        expect(result).toMatchObject({ code: 254, stdout: '', stderr: expect.stringContaining('directory changed') });
      } else {
        expect(result, result.stderr).toMatchObject({ code: 0, stderr: '' });
        expect(operation !== 'bash' ? Buffer.from(JSON.parse(result.stdout).data, 'base64').toString() : result.stdout).toBe('original');
      }
    });
  }
}

test('edits directly in a local runner and keeps reads unable to modify files', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pipal-development-runner-'));
  const directory = await realpath(temp.path);
  const file = join(directory, 'marker');
  await writeFile(file, 'original');
  const edits = [{ oldText: 'original', newText: 'updated' }];
  const read = await invoke(directory, 'read', '.', undefined, 'marker', edits);
  expect(Buffer.from(JSON.parse(read.stdout).data, 'base64').toString()).toBe('original');
  const edit = await invoke(directory, 'change', '.', undefined, 'marker', edits);
  expect(edit).toMatchObject({ code: 0, stderr: '', stdout: '{}\n' });
  expect(await readFile(file, 'utf8')).toBe('updated');
});

test('leaves a concurrent save intact when it arrives while the edit is staged', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pipal-development-runner-'));
  const directory = await realpath(temp.path);
  const file = join(directory, 'marker');
  await writeFile(file, 'original');
  const result = await invoke(directory, 'change', '.', 'during-edit', 'marker', [{ oldText: 'original', newText: 'edited' }]);
  expect(JSON.parse(result.stdout).error).toContain('changed during the edit');
  expect(await readFile(file, 'utf8')).toBe('saved elsewhere');
});

test('rejects a working directory outside the selected project', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pipal-development-runner-'));
  const directory = join(await realpath(temp.path), 'project');
  await mkdir(directory);
  expect(await invoke(directory, 'bash', '..')).toMatchObject({ code: 1, stdout: '',
    stderr: expect.stringContaining('Choose a working directory inside the selected project.') });
});

test('limits the local read request by encoded JSON bytes, including escaping', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pipal-development-runner-'));
  const directory = await realpath(temp.path);
  const result = await invoke(directory, 'read', '.', undefined, '"'.repeat(512 * 1024));
  expect(result).toMatchObject({ code: 0, stderr: '' });
  expect(JSON.parse(result.stdout)).toEqual({ error: 'The project file request is too large.' });
});
