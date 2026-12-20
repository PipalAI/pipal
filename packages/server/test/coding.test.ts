import { spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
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
    fauxToolCall('write', { path: 'feature.txt', content: 'changed\n' }),
    fauxToolCall('edit', { path: 'feature.txt', edits: [{ oldText: 'original', newText: 'changed' }] }),
    fauxToolCall('bash', { command: 'echo changed > feature.txt' }),
    fauxToolCall('powershell', { command: 'Set-Content feature.txt changed' })
  ]);
  expect(offered.sort()).toEqual(['read', 'ls', 'find', 'grep', 'create_routine', 'list_routines', 'update_routine', 'pause_routine', 'delete_routine'].sort());
  expect(results.map(result => result.failed)).toEqual([false, true, true, true, true]);
  expect(results[0].text.trim()).toBe('original');
  expect(await readFile(join(project, 'feature.txt'), 'utf8')).toBe('original\n');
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
  expect(offered.sort()).toEqual(['read', 'ls', 'find', 'grep', 'create_routine', 'list_routines', 'update_routine', 'pause_routine', 'delete_routine'].sort());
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
    'visible.txt:1:test value 42', 'visible.txt:2:' + long.slice(0, 300), 'visible.txt:3:test value 46'
  ]);
});
