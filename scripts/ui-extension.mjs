import { execFileSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, mkdtempDisposableSync, openSync, realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { bundledUiExtensions } from '../packages/web/src/lib/bundled-ui-extensions.ts';

const sourceRoot = resolve(import.meta.dirname, '../packages/web/src');
const activeDir = join(sourceRoot, '.pipal-ui-active');
const snapshots = join(sourceRoot, '.pipal-ui');
const usage = 'Usage: pnpm ui-extension enable <id> <checkout> <full-commit> | disable <id>';

function repositorySource(checkout, git) {
  let remote;
  try {
    remote = git(['config', '--local', '--get', 'remote.origin.url']).toString().trim();
  } catch {
    return checkout;
  }
  // Keep authentication details from a clone URL out of the activation record.
  if (/^(https?|ssh|git|file):\/\//i.test(remote)) {
    const url = new URL(remote);
    return `${url.protocol}//${url.host}${url.pathname}`;
  }
  const scp = remote.match(/^(?:[^@/:\s]+@)?([\w.-]+):([^?#\s]+)$/);
  if (scp) return `${scp[1]}:${scp[2]}`;
  if (/^(?:\/|\.\.?\/)/.test(remote)) return resolve(checkout, remote);
  return checkout;
}

function exportTree(git, commit, destination) {
  const tree = new TextDecoder('utf-8', { fatal: true }).decode(
    git(['ls-tree', '-rz', '--full-tree', commit])
  );
  const entries = [];
  for (const record of tree.split('\0')) {
    if (!record) continue;
    const headerEnd = record.indexOf('\t');
    const [mode, type, hash] = record.slice(0, headerEnd).split(' ');
    const path = record.slice(headerEnd + 1);
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) {
      throw new Error(`Expected a regular file at ${JSON.stringify(path)}. Symlinks and submodules are unsupported.`);
    }
    const parts = path.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
        || /[\\:\x00-\x1f]/.test(path)) {
      throw new Error(`Unsupported Git tree path: ${JSON.stringify(path)}.`);
    }
    if (path === 'index.ts' || path === 'index.js') entries.push(path);
    const file = join(destination, ...parts);
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'wx', 0o444);
    try {
      // Copy the object bytes directly. Checkout filters, hooks, untracked files and local edits
      // cannot affect the snapshot, and binary assets do not need to fit in a JS buffer.
      git(['cat-file', 'blob', hash], fd);
    } finally {
      closeSync(fd);
    }
  }
  if (entries.length !== 1) throw new Error('The commit must contain exactly one root index.ts or index.js.');
  return entries[0];
}

function enable(id, checkoutPath, revision) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(revision)) {
    throw new Error('Supply the full Git commit ID you reviewed.');
  }
  const checkout = realpathSync(checkoutPath);
  function git(args, output = 'pipe') {
    return execFileSync('git', ['--no-replace-objects', '-C', checkout, ...args], {
      stdio: ['ignore', output, 'pipe'],
      env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' }
    });
  }
  if (realpathSync(git(['rev-parse', '--show-toplevel']).toString().trimEnd()) !== checkout) {
    throw new Error('Supply the root directory of the cloned Git repository.');
  }
  const commit = git(['rev-parse', '--verify', revision + '^{commit}']).toString().trim();
  if (commit !== revision.toLowerCase()) throw new Error('The revision must be an exact commit ID.');
  const source = repositorySource(checkout, git);
  const snapshot = id + '-' + commit;
  mkdirSync(snapshots, { recursive: true });
  mkdirSync(activeDir, { recursive: true });
  using staging = mkdtempDisposableSync(join(snapshots, '.stage-'));
  const tree = join(staging.path, 'tree');
  mkdirSync(tree);
  const entry = exportTree(git, commit, tree);
  try {
    renameSync(tree, join(snapshots, snapshot));
  } catch (error) {
    // Concurrent and repeated enables can publish the same immutable snapshot.
    if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
  const record = JSON.stringify({ source, commit });
  const module = JSON.stringify(`../.pipal-ui/${snapshot}/${entry}`);
  const pointer = join(staging.path, 'activation');
  writeFileSync(pointer, `export const provenance = ${record};\nexport { default } from ${module};\n`);
  renameSync(pointer, join(activeDir, id + '.js'));
  console.log(`Enabled ${id} at ${commit}. Rebuild the web client and reload Pipal.`);
}

try {
  const [command, id, ...args] = process.argv.slice(2);
  if (!id || !/^[a-z][a-z0-9._-]*$/.test(id)) throw new Error(usage);
  const bundled = bundledUiExtensions.includes(id);
  const pointer = join(activeDir, id + '.js');
  if (bundled && !(command === 'disable' && existsSync(pointer))) {
    throw new Error(`${id} is bundled with Pipal. Use Settings → Extensions to turn it on or off.`);
  }
  if (command === 'enable' && args.length === 2) {
    enable(id, args[0], args[1]);
  } else if (command === 'disable' && !args.length) {
    rmSync(pointer, { force: true });
    const result = bundled ? `Removed the Git pin for ${id}. Pipal will use its bundled version.` : `Disabled ${id}.`;
    console.log(`${result} Rebuild the web client and reload Pipal.`);
  } else {
    throw new Error(usage);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
