import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
const project = join(import.meta.dirname, '..');
const webSource = join(project, 'packages/web');

it('bundles only explicitly enabled Git revisions across installs, updates and removal', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'pipal-ui-install-'));
  const web = join(fixture, 'packages/web');
  const cli = join(fixture, 'scripts/ui-extension.mjs');
  const checkout = join(web, 'src/extensions/sample');
  const repo = join(fixture, 'publisher');
  const extensionId = 'example.sample';
  const config = '[extensions]\nenabled = ["pipal.delegate"]\n';
  async function build() {
    await exec(process.execPath, [join(webSource, 'node_modules/vite/bin/vite.js'), 'build', '--base=/ai/'], { cwd: web });
    const assets = join(web, 'build/assets');
    const files = (await readdir(assets)).filter(file => /\.(js|css)$/.test(file));
    const bundles = await Promise.all(files.map(file => readFile(join(assets, file), 'utf8')));
    return [await readFile(join(web, 'build/index.html'), 'utf8'), ...bundles].join('\n');
  }
  function git(directory: string, ...args: string[]) {
    return exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost',
      '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: directory });
  }
  function entry(label: string) {
    return `export default {id: '${extensionId}', commands: [{command: '/sample', label: '${label}', run() {}}]};\n`;
  }
  async function commit(directory: string) {
    await git(directory, 'add', '.');
    await git(directory, 'commit', '-qm', 'Reviewable extension source');
    return (await git(directory, 'rev-parse', 'HEAD')).stdout.trim();
  }
  function enable(revision: string) {
    return exec(process.execPath, [cli, 'enable', extensionId, checkout, revision], { cwd: fixture });
  }

  try {
    // Exercise the shipped app and CLI while keeping operator-managed extensions out of the fixture.
    const skipped = new Set(['node_modules', 'build', '.pipal-ui', '.pipal-ui-active']);
    const extensions = join(webSource, 'src/extensions');
    await cp(webSource, web, { recursive: true, filter: path =>
      !skipped.has(basename(path)) && (dirname(path) !== extensions || basename(path) === 'prompt-starters') });
    await symlink(join(webSource, 'node_modules'), join(web, 'node_modules'), 'dir');
    await cp(join(project, 'package.json'), join(fixture, 'package.json'));
    await cp(join(project, 'tsconfig.base.json'), join(fixture, 'tsconfig.base.json'));
    await mkdir(join(fixture, 'scripts'));
    await cp(join(project, 'scripts/ui-extension.mjs'), cli);
    await writeFile(join(fixture, 'config.toml'), config);

    await mkdir(repo);
    await git(repo, 'init', '-q');
    await writeFile(join(repo, 'index.js'), entry('PIPAL_SAMPLE_RELEASE_ONE'));
    await writeFile(join(repo, 'host.mjs'), "export const name = 'PIPAL_SAMPLE_HOST_ONLY';\n");
    const darkThemes = join(repo, 'themes/dark');
    await mkdir(darkThemes, { recursive: true });
    await writeFile(join(darkThemes, 'sample.css'), '/* Theme: Sample blue */\n/* Preferred theme */\n[data-palette="sample"]{--test:PIPAL_SAMPLE_PALETTE}\n');
    const first = await commit(repo);
    await git(fixture, 'clone', '-q', repo, checkout);
    const disabled = await build();
    expect(disabled).toContain('/starter');
    expect(disabled).not.toContain('PIPAL_SAMPLE_');

    await writeFile(join(checkout, 'index.js'), entry('PIPAL_SAMPLE_DIRTY'));
    await expect(enable('HEAD')).rejects.toThrow();
    await enable(first);
    const pointer = join(web, 'src/.pipal-ui-active', extensionId + '.js');
    expect(await readFile(pointer, 'utf8')).toContain(first);
    const enabled = await build();
    expect(enabled).toContain('PIPAL_SAMPLE_RELEASE_ONE');
    expect(enabled).toContain(`data-label="Sample blue" data-preferred="true" data-extension="${extensionId}"`);
    const sheet = enabled.match(/<link rel="stylesheet" href="\/ai\/assets\/([^"]+)" disabled data-extension="example\.sample"/);
    expect(sheet).toBeTruthy();
    expect(await readFile(join(web, 'build/assets', sheet![1]), 'utf8')).toContain('PIPAL_SAMPLE_PALETTE');
    expect(enabled).not.toContain('PIPAL_SAMPLE_DIRTY');
    expect(enabled).not.toContain('PIPAL_SAMPLE_HOST_ONLY');

    await writeFile(join(checkout, 'index.js'), entry('PIPAL_SAMPLE_RELEASE_TWO'));
    const second = await commit(checkout);
    const pinned = await build();
    expect(pinned).toContain('PIPAL_SAMPLE_RELEASE_ONE');
    expect(pinned).not.toContain('PIPAL_SAMPLE_RELEASE_TWO');

    await enable(second);
    const updated = await build();
    expect(updated).toContain('PIPAL_SAMPLE_RELEASE_TWO');
    expect(updated).not.toContain('PIPAL_SAMPLE_RELEASE_ONE');

    await symlink('index.js', join(checkout, 'alias.js'));
    const unsupported = await commit(checkout);
    const lastApproval = await readFile(pointer, 'utf8');
    await expect(enable(unsupported)).rejects.toThrow();
    expect(await readFile(pointer, 'utf8')).toBe(lastApproval);

    await exec(process.execPath, [cli, 'disable', extensionId], { cwd: fixture });
    expect(await build()).not.toContain('PIPAL_SAMPLE_');
    expect(await readFile(join(fixture, 'config.toml'), 'utf8')).toBe(config);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}, 45_000);
