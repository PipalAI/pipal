// Run by Node on the selected machine. The open input stream is the foreground command's lease.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve, relative, isAbsolute } from 'node:path';

async function run(request) {
  const { user, directory, identity, operation } = request;
  if (process.getuid() === 0 || process.geteuid() === 0 || userInfo().username !== user) throw new Error('Unexpected development account.');
  const machine = request.localMachineId ?? (await readFile('/etc/machine-id', 'utf8')).trim();
  if (!machine) throw new Error('The development machine has no machine ID.');
  async function identify(path, from = path) {
    const root = await realpath(from);
    const info = await stat(from, { bigint: true });
    if (path !== root || !info.isDirectory()) throw new Error('Use a canonical development directory.');
    return [machine, process.getuid(), root, String(info.dev), String(info.ino), String(info.birthtimeNs)].join(':');
  }
  const actual = await identify(directory).catch(error => {
    if (operation === 'inspect') throw error;
    return undefined;
  });
  if (operation === 'inspect') {
    await access(directory, constants.W_OK | constants.X_OK);
    await access('/bin/bash', constants.X_OK);
    console.log(JSON.stringify({ identity: actual, machine, uid: process.getuid() }));
    return;
  }
  function changedDirectory() {
    console.error('The development account or directory changed. Select the new project in a new chat.');
    process.exitCode = 254; // The caller verifies this status separately from Bash output.
  }
  if (!actual || identity !== actual) return changedDirectory();
  if (operation === 'listProjects' || operation === 'openProject') {
    const names = new RegExp(request.namePattern);
    const parent = request.nested ? resolve(directory, '.pipal-projects') : directory;
    async function openDirectory(path) {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST' || !(await lstat(path)).isDirectory()) throw error; }
      return identify(path);
    }
    if (request.nested) {
      if (operation === 'openProject') await openDirectory(parent);
      else try {
        await identify(parent);
        await access(parent, constants.W_OK | constants.X_OK);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        console.log('[]');
        return;
      }
    }
    if (operation === 'openProject') {
      if (typeof request.name !== 'string' || !names.test(request.name)) throw new Error('Invalid project name.');
      const path = resolve(parent, request.name);
      try {
        console.log(JSON.stringify({ id: request.name, directory: path, identity: await openDirectory(path) }));
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // A regular file or symlink already owns this name.
        console.log(JSON.stringify({ conflict: true }));
      }
    } else {
      const projects = [];
      for (const entry of await readdir(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || !names.test(entry.name)) continue;
        const path = resolve(parent, entry.name);
        try { projects.push({ id: entry.name, directory: path, identity: await identify(path) }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      console.log(JSON.stringify(projects));
    }
    return;
  }
  const cwd = await realpath(resolve(directory, request.cwd ?? '.'));
  const rel = relative(directory, cwd);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Choose a working directory inside the selected project.');
  process.chdir(cwd);
  // Verify from the pinned directory; spawning by path could reopen a replacement.
  if (identity !== await identify(directory, relative(cwd, directory) || '.').catch(() => undefined)) {
    return changedDirectory();
  }
  if (process.stdin.readableEnded || process.stdin.destroyed) return;
  if (operation === 'read' || operation === 'change') {
    // A local runner already owns a pinned cwd for this one request.
    process.stdin.once('end', () => process.exit(1));
    setTimeout(() => process.exit(124), request.timeout * 1000).unref();
    const { runProjectFile } = await import('./project-files.mjs');
    return runProjectFile(operation === 'read' ? { path: request.file.path } : request.file);
  }
  if (operation === 'background') {
    const { worker, directory, lifetime } = request.job;
    const supervisor = spawn(process.execPath, [worker, directory, String(lifetime), request.command],
      { detached: true, stdio: 'ignore' });
    await once(supervisor, 'spawn');
    supervisor.unref();
    return;
  }
  const file = operation === 'file';
  const child = file
    ? spawn(process.execPath, ['--input-type=module', '-e', request.worker], { detached: true, stdio: ['pipe', 'inherit', 'inherit'] })
    : spawn('/bin/bash', ['--noprofile', '--norc', '-c', request.command], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
  if (file) {
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request.file));
  }
  function cancel() {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  let expired = false;
  process.stdin.once('end', cancel);
  process.once('SIGHUP', cancel);
  process.once('SIGTERM', cancel);
  const timeout = setTimeout(() => { expired = true; cancel(); }, request.timeout * 1000);
  try {
    const [code] = await once(child, 'exit');
    if (expired) console.error(`Development command timed out after ${request.timeout} seconds.`);
    process.exitCode = expired ? 124 : code ?? 1;
  } finally {
    clearTimeout(timeout);
    cancel(); // Background services belong to Docker or the user's service manager.
    process.stdin.off('end', cancel);
    process.off('SIGHUP', cancel);
    process.off('SIGTERM', cancel);
  }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', function receive(chunk) {
  input += chunk;
  if (!input.endsWith('\n')) return;
  process.stdin.off('data', receive);
  Promise.resolve().then(() => run(JSON.parse(input))).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  }).finally(() => process.stdin.destroy());
});
