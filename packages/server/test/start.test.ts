import { execFileSync } from 'node:child_process';
import { chmod, chown, copyFile, link, lstat, mkdir, mkdtempDisposable, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const bootstrap = new URL('../src/start.mjs', import.meta.url);
const hasEffectiveUid = process.geteuid !== undefined;
const isDarwin = process.platform === 'darwin';

async function privateHomeUnder(directory: string) {
  try {
    const parent = await realpath(directory);
    const uid = process.geteuid!();
    for (let path = parent; ; path = dirname(path)) {
      const info = await lstat(path);
      if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) || (info.mode & 0o022)) return;
      if (dirname(path) === path) break;
    }
    return await mkdtempDisposable(join(parent, '.pipal-start-'));
  } catch {
    return undefined;
  }
}

async function privateHome() {
  // Checkouts under a shared directory cannot exercise cache creation or the leaf checks.
  const home = await privateHomeUnder(tmpdir()) ?? await privateHomeUnder(root) ?? await privateHomeUnder(homedir());
  if (home) return home;
  try { return await privateHomeUnder(userInfo().homedir); }
  catch { return undefined; }
}

async function start(home: string, { disabled, cache = '', exerciseAutomaticCache = false }:
  { disabled?: string; cache?: string; exerciseAutomaticCache?: boolean } = {}) {
  const entry = join(home, 'start.mjs');
  await copyFile(bootstrap, entry);
  await writeFile(join(home, 'package.json'), '{"type":"module"}\n');
  await writeFile(join(home, 'host.ts'), `
    import { getCompileCacheDir } from 'node:module';
    export function start() { console.log(getCompileCacheDir() ?? 'uncached'); }
  `);
  // Exercise the other POSIX branch on macOS with private, inert fixtures.
  const args = isDarwin && exerciseAutomaticCache
    ? ['--import', 'data:text/javascript,Object.defineProperty(process,"platform",{value:"linux"})', entry]
    : [entry];
  return execFileSync(process.execPath, args, {
    env: { HOME: home, NODE_COMPILE_CACHE: cache, ...(disabled === undefined ? {} : { NODE_DISABLE_COMPILE_CACHE: disabled }) },
    encoding: 'utf8'
  }).trim();
}

const startWithAutomaticCache = (home: string) => start(home, { exerciseAutomaticCache: true });

it.runIf(hasEffectiveUid)('enables and reuses a private cache on the automatic POSIX path', async ({ skip }) => {
  await using home = await privateHome();
  if (!home) return skip('No writable directory with trusted ancestors for a private test home.');
  const cache = join(home.path, '.cache', 'pipal-node');
  const versionDir = await startWithAutomaticCache(home.path);
  expect(versionDir.startsWith(cache + '/')).toBe(true);
  const cacheStat = await stat(cache);
  expect(cacheStat.uid).toBe(process.geteuid!());
  expect(cacheStat.mode & 0o777).toBe(0o700);
  expect((await stat(versionDir)).mode & 0o777).toBe(0o700);
  await writeFile(join(versionDir, 'inert'), 'fixture', { mode: 0o644 });
  expect(await startWithAutomaticCache(home.path)).toBe(versionDir);
});

it.runIf(isDarwin)('skips automatic caching on macOS with an otherwise eligible home', async ({ skip }) => {
  await using home = await privateHome();
  if (!home) return skip('No writable directory with trusted ancestors for a private test home.');
  expect(await start(home.path)).toBe('uncached');
  await expect(lstat(join(home.path, '.cache'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('uses the operator-selected cache without creating the default cache', async () => {
  await using home = await mkdtempDisposable(join(await realpath(tmpdir()), '.pipal-start-'));
  const cache = join(home.path, 'operator-cache');
  await mkdir(cache, { mode: 0o700 });
  expect(dirname(await start(home.path, { cache }))).toBe(cache);
  await expect(lstat(join(home.path, '.cache', 'pipal-node'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.runIf(hasEffectiveUid).for(['1', ''])('leaves the cache absent with NODE_DISABLE_COMPILE_CACHE set to %j', async (disabled, { skip }) => {
  await using home = await privateHome();
  if (!home) return skip('No writable directory with trusted ancestors for a private test home.');
  expect(await start(home.path, { disabled, exerciseAutomaticCache: true })).toBe('uncached');
  expect((await readdir(home.path)).sort()).toEqual(['host.ts', 'package.json', 'start.mjs']);
});

it.runIf(hasEffectiveUid).for(['public leaf', 'writable parent', 'parent link', 'leaf link', 'version link'])(
  'starts without caching with a %s cache path', async (kind, { skip }) => {
    await using home = await privateHome();
    if (!home) return skip('No writable directory with trusted ancestors for a private test home.');
    const parent = join(home.path, '.cache');
    const cache = join(parent, 'pipal-node');
    const target = join(home.path, 'target');
    await mkdir(target, { mode: 0o700 });
    if (kind === 'parent link') await symlink(target, parent);
    else {
      await mkdir(parent, { mode: 0o700 });
      if (kind === 'leaf link') await symlink(target, cache);
      else {
        await mkdir(cache, { mode: 0o700 });
        if (kind === 'public leaf') await chmod(cache, 0o755);
        if (kind === 'writable parent') await chmod(parent, 0o770);
        if (kind === 'version link') await symlink(target, join(cache, 'version'));
      }
    }
    expect(await startWithAutomaticCache(home.path)).toBe('uncached');
    expect(await readdir(target)).toEqual([]);
  }
);

it.runIf(hasEffectiveUid).for([
  'directory', 'symbolic link', 'hard link', 'group writable', 'other writable',
  ...(process.geteuid?.() === 0 ? ['different owner'] : [])
])('skips automatic caching for a version entry that is %s', async (kind, { skip }) => {
  await using home = await privateHome();
  if (!home) return skip('No writable directory with trusted ancestors for a private test home.');
  // Use a version directory the child would otherwise leave alone.
  const version = join(home.path, '.cache', 'pipal-node', 'other-version');
  await mkdir(version, { mode: 0o700, recursive: true });
  const entry = join(version, 'inert');
  if (kind === 'directory') await mkdir(entry);
  else if (kind === 'symbolic link' || kind === 'hard link') {
    const target = join(home.path, 'inert');
    await writeFile(target, 'fixture', { mode: 0o600 });
    await (kind === 'symbolic link' ? symlink : link)(target, entry);
  } else {
    await writeFile(entry, 'fixture', { mode: 0o600 });
    if (kind === 'different owner') await chown(entry, 65534, 65534);
    else await chmod(entry, kind === 'group writable' ? 0o620 : 0o602);
  }
  expect(await startWithAutomaticCache(home.path)).toBe('uncached');
});
