import { spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@pipal/core';
import { loadAgent } from '@pipal/core/agent';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createProjectReadExtension } from '../src/coding.ts';

let root: string;
let project: string;
let data: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pipal-coding-'));
  project = join(root, 'project');
  data = join(project, 'private-store');
  await mkdir(data, { recursive: true, mode: 0o700 });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function run(calls: ReturnType<typeof fauxToolCall>[]) {
  const extensions = [await createProjectReadExtension(project, data)];
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/chat.md', import.meta.url)));
  let offered: string[] = [];
  const runtime = await createRuntime({
    agent, extensions, dataDir: data, delegationEnabled: false,
    mockResponse: ctx => {
      const index = ctx.messages.filter(msg => msg.role === 'toolResult').length;
      if (index === 0) offered = getCurrentTools(ctx.messages).map(tool => tool.name);
      const call = calls[index];
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Use the project tools.', 'coding-test');
    for await (const view of runtime.watch(id, AbortSignal.timeout(4500))) {
      if (view.status === 'idle') return { offered, results: view.messages.filter(msg => msg.role === 'tool') };
    }
    throw new Error('The project tools did not finish.');
  } finally { await runtime.close(); }
}

it('requires a dedicated project outside hidden directories and the home root', async () => {
  const hidden = join(root, '.private');
  await mkdir(hidden);
  for (const directory of [hidden, homedir(), data]) {
    await expect(createProjectReadExtension(directory, data)).rejects.toThrow('extensions.coding_root');
  }
});

it('lets Pipal inspect project files and rejects legacy writes and shell calls', async () => {
  await writeFile(join(project, 'feature.txt'), 'original\n');
  const { offered, results } = await run([
    fauxToolCall('read', { path: 'feature.txt' }),
    fauxToolCall('read', { path: 'feature.txt', start_line: 2, end_line: 3 }),
    fauxToolCall('write', { path: 'feature.txt', content: 'changed\n' }),
    fauxToolCall('edit', { path: 'feature.txt', edits: [{ oldText: 'original', newText: 'changed' }] }),
    fauxToolCall('bash', { command: 'echo changed > feature.txt' }),
    fauxToolCall('powershell', { command: 'Set-Content feature.txt changed' })
  ]);
  expect(offered.sort()).toEqual(['read', 'ls', 'find', 'grep', 'create_routine', 'list_routines'].sort());
  expect(results.map(result => result.failed)).toEqual([false, true, true, true, true, true]);
  expect(results[0].text.trim()).toBe('original');
  expect(await readFile(join(project, 'feature.txt'), 'utf8')).toBe('original\n');
});

it('reads literal names even when Pi would normalize them to a different file', async () => {
  await writeFile(join(project, 'test file'), 'other');
  await mkdir(join(project, '~'));
  const names = ['@test file', 'test\u00a0file', '~/test file'];
  for (const name of names) await writeFile(join(project, name), name);
  const { results } = await run(names.map(path => fauxToolCall('read', { path })));
  expect(results.map(result => result.text)).toEqual(names);
});

it('keeps host project access read-only and denies paths into private storage', async () => {
  await writeFile(join(data, 'sentinel.txt'), 'private');
  await writeFile(join(project, '.gitignore'), 'node_modules\n');
  await writeFile(join(project, '.env'), 'private');
  const { offered, results } = await run([
    fauxToolCall('ls', {}),
    fauxToolCall('read', { path: '.gitignore' }),
    fauxToolCall('read', { path: 'private-store/sentinel.txt' }),
    fauxToolCall('read', { path: '.env' }),
    fauxToolCall('write', { path: 'new.txt', content: 'unauthorized' })
  ]);
  expect(offered.sort()).toEqual(['read', 'ls', 'find', 'grep', 'create_routine', 'list_routines'].sort());
  expect(results.map(result => result.failed)).toEqual([false, false, true, true, true]);
  expect(results[0].text.trim()).toBe('.gitignore');
  expect(results[2].text).not.toContain('private\n');
  await expect(readFile(join(project, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.skipIf(process.platform === 'win32')('rejects reads outside the project and through symlinked parents', async () => {
  const target = join(root, 'outside.txt');
  await writeFile(target, 'outside');
  await symlink(root, join(project, 'link'));
  const { results } = await run([
    fauxToolCall('read', { path: 'link/outside.txt' }),
    fauxToolCall('read', { path: '../outside.txt' })
  ]);
  expect(results.map(result => result.failed)).toEqual([true, true]);
  expect(results.every(result => result.text.includes('Use a path inside the coding project'))).toBe(true);
});

it.skipIf(spawnSync('rg', ['--version']).status !== 0)('searches by glob and regex while honoring ignores and excluding storage', async () => {
  const long = 'test value 45 ' + 'x'.repeat(180_000);
  await writeFile(join(project, 'visible.txt'), 'test value 42\n' + long + '\ntest value 46\n');
  await writeFile(join(project, '.ignore'), 'ignored.txt\n');
  await writeFile(join(project, 'ignored.txt'), 'test value 43\n');
  await writeFile(join(data, 'sentinel.txt'), 'test value 44\n');
  await mkdir(join(project, 'docs', 'nested'), { recursive: true });
  await writeFile(join(project, 'docs', 'readme.md'), 'test value 47\ntest value 48\n');
  await writeFile(join(project, 'docs', 'nested', 'readme.md'), 'test value 49\ntest value 50\n');
  await link(join(data, 'sentinel.txt'), join(project, 'linked.txt'));
  const { results } = await run([
    fauxToolCall('find', { pattern: '*.txt' }),
    fauxToolCall('grep', { pattern: 'value [0-9]+', glob: '*.txt' }),
    fauxToolCall('find', { path: 'docs', pattern: 'nested/*.md' }),
    fauxToolCall('grep', { path: 'docs', pattern: 'value', glob: './*.md' })
  ]);
  expect(results.map(result => result.failed)).toEqual([false, false, false, false]);
  expect(results[2].text.trim()).toBe('docs/nested/readme.md');
  expect(results[3].text.trim().split('\n')).toEqual(['docs/readme.md:1:test value 47', 'docs/readme.md:2:test value 48']);
  expect(results[0].text.trim()).toBe('visible.txt');
  expect(results[1].text.trim().split('\n')).toEqual([
    'visible.txt:1:test value 42', 'visible.txt:2:' + long.slice(0, 300) + '…', 'visible.txt:3:test value 46'
  ]);
});

it.skipIf(spawnSync('rg', ['--version']).status !== 0)('matches extension case like the host glob matcher', async () => {
  const file = 'docs/Item.TS', pattern = '**/*.ts';
  await mkdir(join(project, 'docs'));
  await writeFile(join(project, file), 'needle');
  const { results } = await run([
    fauxToolCall('find', { pattern }),
    fauxToolCall('grep', { pattern: 'needle', glob: pattern })
  ]);
  expect(results.map(result => result.text.trim())).toEqual(posix.matchesGlob(file, pattern)
    ? [file, file + ':1:needle'] : ['No matches.', 'No matches in searched text.']);
});

it.skipIf(spawnSync('rg', ['--version']).status !== 0)('shows the match in a clipped UTF-8 line and marks only confirmed overflows', async () => {
  const rows = Array.from({ length: 51 }, (_, index) => 'target ' + (index + 1));
  const wide = '👋'.repeat(150) + '字target' + '界'.repeat(150);
  await writeFile(join(project, 'wide.ts'), 'first\n' + wide + '\n');
  await writeFile(join(project, 'fifty.ts'), rows.slice(0, 50).join('\n'));
  await writeFile(join(project, 'more.ts'), rows.join('\n'));
  const { results } = await run(['wide.ts', 'fifty.ts', 'more.ts'].map(path => fauxToolCall('grep', { pattern: 'target', path })));
  expect(results.map(result => result.failed)).toEqual([false, false, false]);
  expect(results[0].text.trim()).toMatch(/^wide\.ts:2:…👋+字target界+…$/u);
  expect(results[1].text.trim().split('\n')).toHaveLength(50);
  expect(results[2].text).toContain('more.ts:50:target 50\nmore.ts: [More than 50 matching lines');
  expect(results[2].text).not.toContain('target 51');
});

it.skipIf(spawnSync('rg', ['--version']).status !== 0)('distinguishes a filtered directory search from an explicit file and a binary match', async () => {
  await writeFile(join(project, '.ignore'), 'ignored.ts\n');
  await writeFile(join(project, 'ignored.ts'), 'target ignored\n');
  await writeFile(join(project, 'blob.bin'), 'target binary\n' + 'x'.repeat(100_000) + '\0tail');
  await writeFile(join(project, 'encoded.ts'), Buffer.from('target encoded\xff', 'latin1'));
  const { results } = await run([
    fauxToolCall('grep', { pattern: 'target ignored' }),
    fauxToolCall('grep', { pattern: 'target ignored', path: 'ignored.ts' }),
    fauxToolCall('grep', { pattern: 'target', path: 'blob.bin' }),
    fauxToolCall('grep', { pattern: 'target', path: 'encoded.ts' })
  ]);
  expect(results.map(result => result.failed)).toEqual([false, false, false, false]);
  expect(results[0].text).toContain('No matches in searched text');
  expect(results[1].text.trim()).toBe('ignored.ts:1:target ignored');
  expect(results[2].text.trim()).toBe('blob.bin: [Binary content omitted.]');
  expect(results[3].text.trim()).toBe('encoded.ts:1:[Non-UTF-8 match omitted.]');
});

it.skipIf(spawnSync('rg', ['--version']).status !== 0)('keeps the overall search limit visible to the model', async () => {
  await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(join(project, index + '.ts'), 'value ' + index)));
  await writeFile(join(project, 'extra.js'), 'value 201');
  const { results } = await run([
    fauxToolCall('find', { pattern: '*.ts' }),
    fauxToolCall('find', { pattern: '*' }),
    fauxToolCall('grep', { pattern: 'value' })
  ]);
  expect(results[0].text.trimEnd().split('\n').filter(file => file.endsWith('.ts'))).toHaveLength(200);
  for (const result of results.slice(1)) {
    const lines = result.text.trimEnd().split('\n');
    expect(lines).toHaveLength(200);
    expect(lines.at(-1)).toContain('Search results truncated after 199 entries.');
  }
});

it.skipIf(spawnSync('rg', ['--version']).status !== 0)('handles a literal dash path, missing match offsets and a dense extra line', async () => {
  await writeFile(join(project, '-'), 'first\n' + 'x'.repeat(400) + '\n');
  await writeFile(join(project, 'dense.ts'), 'x'.repeat(80_000) + '\n' + 'x\n'.repeat(49) + 'x'.repeat(800_000));
  const { results } = await run([
    fauxToolCall('grep', { pattern: '\\A', path: '-' }),
    fauxToolCall('grep', { pattern: 'x', path: 'dense.ts' })
  ]);
  expect(results.map(result => result.failed)).toEqual([false, false]);
  expect(results[0].text).toContain('-:1:first');
  expect(results[1].text).toContain('dense.ts: [Oversized match omitted.');
  expect(results[1].text).toContain('dense.ts:50:x\ndense.ts: [More than 50 matching lines');
});
