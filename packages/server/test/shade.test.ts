import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { loadExtensionModules } from '../src/extensions.ts';

let root: string, dataDir: string, call: Awaited<ReturnType<typeof connect>>;

async function connect() {
  const config = await loadConfig(join(root, 'config.toml'));
  const modules = await loadExtensionModules(config.extensionModules, config.dataDir);
  const shade = modules.find(mod => mod.name === 'shade');
  if (!shade?.fetch) throw new Error('Missing Shade notes handler.');
  const fetch = shade.fetch;
  return async (method: string, suffix = '', data?: unknown) => {
    const url = new URL('https://pipal.example/sub/api/v1/extensions/shade/notes' + suffix);
    const request = new Request(url, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    });
    const response = await fetch(request, '/notes' + suffix.split('?')[0]);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    return { status: response.status, data: await response.json() };
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'shade-notes-'));
  await writeFile(join(root, 'config.toml'), '');
  dataDir = join(root, 'data/extensions/shade');
  call = await connect();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('keeps notes across clients in one private SQLite file created on first use', async () => {
  expect(await readdir(dataDir)).toEqual([]);
  const source = { url: 'https://pipal.example/sub/chats/123#msg-2', title: '  Daily\n review ' };
  const body = '# **Release** plan\r\n\n- [x] test [v2](https://example.com)\0';
  const { status, data: saved } = await call('POST', '', { body, source });
  expect(status).toBe(201);
  expect(saved).toMatchObject({
    title: 'Release plan', snippet: 'test v2', body: body.replace('\r\n', '\n').replace('\0', ''),
    source: { ...source, title: 'Daily review' }
  });
  const other = await connect();
  expect((await other('GET', '/' + saved.id)).data).toEqual(saved);
  expect((await stat(join(dataDir, 'notes.sqlite'))).mode & 0o777).toBe(0o600);
  expect((await readdir(dataDir)).every(file => file.startsWith('notes.sqlite'))).toBe(true);
});

it('requires every literal term, ranks title matches and returns summaries', async () => {
  const a = (await call('POST', '', { body: 'Plan for launch\n100%_done' })).data;
  const b = (await call('POST', '', { body: 'Checklist\n100%_done', pinned: true,
    source: { url: 'https://pipal.example/sub/chats/123', title: 'Launch plan' } })).data;
  await call('POST', '', { body: 'Plan for later\n100AXdone' });
  const result = (await call('GET', '?q=plan%20100%25_done')).data;
  expect(result.total).toBe(3);
  expect(result.notes).toMatchObject([{ id: a.id }, { id: b.id }]);
  for (const row of result.notes) expect(row).not.toHaveProperty('body');
  expect((await call('GET', '?limit=1')).data.notes[0].id).toBe(b.id);
  expect((await call('GET', '?limit=oops')).status).toBe(400);
});

it('matches literal title phrases before limiting switcher results', async () => {
  const match = (await call('POST', '', { body: 'Release 100% build_log' })).data;
  await call('POST', '', { body: 'Release plan\n100% build_log', pinned: true });
  await call('POST', '', { body: 'Release 100X buildXlog', pinned: true });
  const { data } = await call('GET', '?scope=title&q=release%20100%25%20build_log&limit=1');
  expect(data).toEqual({ notes: [{ id: match.id, title: match.title }], total: 3 });
});

it('preserves whole Unicode characters at title, snippet and body limits', async () => {
  const body = '🌳'.repeat(121) + '\n' + '🌱'.repeat(161) + '\n' + 'x'.repeat(999716);
  const { status, data } = await call('POST', '', { body });
  expect(status).toBe(201);
  expect(data.title).toBe('🌳'.repeat(120));
  expect(data.snippet).toBe('🌱'.repeat(160));
  expect((await call('POST', '', { body: body + 'x' })).status).toBe(413);
});

it('handles retries idempotently and returns the latest version to stale writers', async () => {
  const id = randomUUID();
  const route = '/' + id;
  const draft = { id, body: 'Local' };
  const created = await call('POST', '', draft);
  expect(created.status).toBe(201);
  const other = await connect();
  expect(await other('POST', '', draft)).toEqual({ status: 200, data: created.data });
  expect((await call('GET')).data.total).toBe(1);
  const pinned = (await call('PATCH', route, { version: 1, pinned: true })).data;
  expect(pinned).toMatchObject({ version: 2, updated_at: created.data.updated_at });
  for (const stale of [
    await other('PATCH', route, { version: 1, body: 'Other tab' }),
    await other('DELETE', route + '?version=1'),
    await other('POST', '', { id, body: 'Other tab' })
  ]) {
    expect(stale.status).toBe(409);
    expect(stale.data.note).toEqual(pinned);
  }
  const edited = (await call('PATCH', route, { version: 2, body: 'Other tab' })).data;
  expect(edited).toMatchObject({ body: 'Other tab', version: 3, pinned: true });
});

it('hides deleted notes, allows undo and expires old trash', async () => {
  const draft = { id: randomUUID(), body: 'Undo me' };
  const note = (await call('POST', '', draft)).data;
  const route = '/' + note.id;
  expect((await call('DELETE', route + '?version=1')).status).toBe(200);
  expect((await call('GET', route)).status).toBe(404);
  expect((await call('GET')).data.total).toBe(0);
  expect((await call('POST', '', draft)).status).toBe(409);
  const again = (await call('POST', route + '/restore')).data;
  expect(again).toEqual({ ...note, version: 2 });
  expect((await call('POST', route + '/restore')).data).toEqual(again);
  expect((await call('DELETE', route)).status).toBe(200);
  using db = new DatabaseSync(join(dataDir, 'notes.sqlite'));
  db.prepare('UPDATE notes SET deleted_at = 1 WHERE id = ?').run(note.id);
  const other = await connect();
  expect((await other('POST', route + '/restore')).status).toBe(404);
  expect(db.prepare('SELECT COUNT(*) AS n FROM notes').get()?.n).toBe(0);
});

it('rejects invalid inputs before saving, including unsafe source URLs', async () => {
  for (const data of [[], null, { id: 2 }, { body: 0 }, { pinned: 'true' },
    { source: 'invalid' }, { source: { url: 'https:///no-authority' } },
    { source: { url: 'javascript:alert(1)' } }, { source: { url: 'https://pipal.example/a b' } }]) {
    expect((await call('POST', '', data)).status).toBe(400);
  }
  expect((await call('POST', '', { body: 'a'.repeat(1_000_001) })).status).toBe(413);
  expect((await call('PATCH', '/unknown1', { version: 1, body: '' })).status).toBe(404);
  expect((await call('PATCH', '/unknown1', { version: 1 })).status).toBe(400);
  expect((await call('DELETE', '/unknown1?version=-1')).status).toBe(400);
  expect((await call('PUT')).status).toBe(405);
  expect((await call('GET')).data.total).toBe(0);
});
