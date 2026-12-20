import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

function trustedDirectory(path, uid) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o022)) {
    throw new Error('Unsafe compile cache path.');
  }
  return stat;
}

function checkAncestors(path, uid) {
  const parent = dirname(path);
  if (parent !== path) checkAncestors(parent, uid);
  return trustedDirectory(path, uid);
}

function ensureDirectory(path, uid) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = trustedDirectory(path, uid);
  if (stat.uid !== uid) throw new Error('Unsafe compile cache owner.');
  return stat;
}

function initCompileCache() {
  // Directory modes alone do not account for extended ACLs on macOS.
  if (process.platform === 'darwin' || process.env.NODE_DISABLE_COMPILE_CACHE !== undefined || process.env.NODE_COMPILE_CACHE) return;
  const uid = process.geteuid?.();
  if (uid === undefined) return;
  const mask = process.umask(0o077);
  try {
    const home = homedir();
    if (!isAbsolute(home) || checkAncestors(resolve(home), uid).uid !== uid) return;
    const parent = join(home, '.cache');
    const cache = join(parent, 'pipal-node');
    ensureDirectory(parent, uid);
    if ((ensureDirectory(cache, uid).mode & 0o7777) !== 0o700) return;
    // Validate the version directories and the existing files Node may load.
    for (const name of readdirSync(cache)) {
      const version = join(cache, name);
      const stat = trustedDirectory(version, uid);
      if (stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) return;
      for (const entry of readdirSync(version)) {
        const file = lstatSync(join(version, entry));
        if (!file.isFile() || file.nlink !== 1 || file.uid !== uid || (file.mode & 0o022)) return;
      }
    }
    enableCompileCache(cache);
  } catch {
    // The server can start without a cache.
  } finally {
    process.umask(mask);
  }
}

initCompileCache();
try {
  const config = import.meta.env?.SSR ? await import('./config-file.ts') : undefined;
  const file = await config?.readConfigFile();
  // Host modules import installed Pi. Their signal tokens must share the host's registry.
  const useSource = config?.selectsHostModule(file.parsed.extensions);
  if (file && !useSource) {
    // Pi normally resolves OAuth flows relative to its installed package.
    const { registerLazyOAuthFlows } = await import('@earendil-works/pi-ai/lazy-oauth');
    registerLazyOAuthFlows();
  }
  const { start } = useSource
    ? await import(new URL('../src/main.ts', import.meta.url).href)
    : await import('./main.ts');
  await start(file);
} catch (error) {
  if (!import.meta.env?.SSR && error instanceof SyntaxError) throw error;
  console.error(error instanceof Error ? error.message : 'Failed to start Pipal.');
  process.exitCode = 1;
}
