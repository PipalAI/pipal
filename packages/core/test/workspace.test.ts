import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createWorkspaceExtension } from '../src/workspace.ts';

let base: string;
let root: string;
let data: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pipal-reader-'));
  root = join(base, 'shared');
  data = join(base, 'store');
  await Promise.all([mkdir(root), mkdir(data)]);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

async function run(toolName: string, args: Record<string, string>, signal?: AbortSignal) {
  const extension = await createWorkspaceExtension(root, data);
  const tool = extension.tools!.find(tool => tool.name === toolName)!;
  type Args = Parameters<typeof tool.execute>;
  const result = await tool.execute(args, {} as Args[1], { abortSignal: signal } as Args[2]);
  const content = result.output?.[0];
  if (content?.type !== 'text') throw new Error('Expected text tool output');
  return content.text;
}
const read = (path: string) => run('workspace_read', { path });
const discover = async (name: string, args: Record<string, string>, signal?: AbortSignal) => JSON.parse(await run(name, args, signal));

it('reads UTF-8 text up to 16 KiB and permits a symlink within the workspace', async () => {
  const text = 'é'.repeat(8192);
  await writeFile(join(root, 'notes'), text);
  await symlink('notes', join(root, 'link'));
  expect(await read('./notes')).toBe(text);
  expect(await read('link')).toBe(text);
  await writeFile(join(root, 'notes'), '\uFEFFshort');
  expect(await read('notes')).toBe('short');
});

it('rejects absolute paths, traversal, escaped directory symlinks, and hidden targets', async () => {
  await writeFile(join(data, 'secret'), 'private');
  await mkdir(join(root, '.ssh'));
  await writeFile(join(root, '.ssh', 'key'), 'private');
  await symlink(data, join(root, 'linked-store'));
  await symlink('.ssh', join(root, 'keys'));
  await symlink(join(data, 'secret'), join(root, 'linked-secret'));
  await link(join(data, 'secret'), join(root, 'hard-link'));
  for (const path of ['../store/secret', join(data, 'secret'), 'linked-store/secret',
    'linked-secret', '.ssh/key', 'keys/key', 'hard-link', 'notes\0.txt']) {
    await expect(read(path), path).rejects.toThrow();
  }
});

it('rejects large files, malformed UTF-8, NUL bytes and directories', async () => {
  await writeFile(join(root, 'large'), Buffer.alloc(16385, 65));
  await writeFile(join(root, 'invalid'), Buffer.from([0xfe, 0xff]));
  await writeFile(join(root, 'binary'), Buffer.from([65, 0, 65]));
  await mkdir(join(root, 'folder'));
  for (const file of ['large', 'invalid', 'binary', 'folder']) await expect(read(file)).rejects.toThrow();
});

it('requires the root and data directory to be disjoint and refuses the whole home', async () => {
  await expect(createWorkspaceExtension(base, data)).rejects.toThrow();
  await expect(createWorkspaceExtension(data, data)).rejects.toThrow();
  const child = join(data, 'nested');
  await mkdir(child);
  await expect(createWorkspaceExtension(child, data)).rejects.toThrow();
  await expect(createWorkspaceExtension(homedir(), data)).rejects.toThrow();
});

it('lists direct entries and searches literal, case-sensitive text recursively with line evidence', async () => {
  await mkdir(join(root, 'source'));
  await writeFile(join(root, 'readme'), 'Uses Foo[1].');
  await writeFile(join(root, 'source', 'model.ts'), 'foo[1]\r\n' + 'x'.repeat(600) + 'Foo[1] and more');
  const listed = await discover('workspace_list', {});
  expect(listed.truncated).toBe(false);
  expect(listed.items).toEqual(expect.arrayContaining([{ path: 'readme', type: 'file' }, { path: 'source', type: 'directory' }]));
  expect(listed.items).toHaveLength(2);
  const search = await discover('workspace_search', { query: 'Foo[1]', path: 'source' });
  expect(search).toEqual({ items: [{ path: join('source', 'model.ts'), line: 2, excerpt: 'x'.repeat(60) + 'Foo[1] and more' }], truncated: false });
});

it('keeps hidden, linked, binary and oversized content out of discovery', async () => {
  await writeFile(join(data, 'secret'), 'needle');
  await symlink(data, join(root, 'linked-store'));
  await link(join(data, 'secret'), join(root, 'hardlink'));
  await symlink(join(data, 'secret'), join(root, 'symlink'));
  await writeFile(join(root, '.hidden'), 'needle');
  await writeFile(join(root, 'large'), 'needle'.repeat(4096));
  await writeFile(join(root, 'binary'), 'needle\0');
  await writeFile(join(root, 'invalid-utf8'), Buffer.from('needle\xff', 'latin1'));
  for (const [name, args] of [['workspace_list', {}], ['workspace_search', { query: 'needle' }]] as const) {
    expect(await discover(name, args)).toEqual({ items: [], truncated: false });
    for (const path of ['linked-store', '../store', data]) await expect(discover(name, { ...args, path })).rejects.toThrow();
  }
});

it('bounds search output and traversal, validates single-line queries, and respects cancellation', async () => {
  await writeFile(join(root, 'many'), 'FOO\n'.repeat(51));
  const found = await discover('workspace_search', { query: 'FOO' });
  expect(found.truncated).toBe(true);
  expect(found.items).toHaveLength(50);
  for (const query of ['', 'a\nb', 'a'.repeat(129)]) await expect(discover('workspace_search', { query })).rejects.toThrow();
  await expect(discover('workspace_list', {}, AbortSignal.abort())).rejects.toThrow();
  await Promise.all(Array.from({ length: 513 }, (_, i) => writeFile(join(root, '.file' + i), '')));
  expect((await discover('workspace_search', { query: 'absent' })).truncated).toBe(true);
});
