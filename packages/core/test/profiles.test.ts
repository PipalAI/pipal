import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadProfiles } from '../src/profiles.ts';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pipal-profiles-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const markdown = (id: string, extra = '') => `---
id: ${id}
name: A profile
provider: faux
model: faux-1
${extra}
---
Follow the instructions.
`;

it('loads Markdown profiles in filename order with bounded settings', async () => {
  await writeFile(join(dir, 'z.md'), markdown('other'));
  await writeFile(join(dir, 'a.md'), markdown('first', 'extensions: [pipal.workspace]\ndelegates: [other]\nmax_turns: 3\nthinking_level: off').replaceAll('\n', '\r\n'));
  const [first, other] = await loadProfiles(dir);
  expect(first).toMatchObject({
    id: 'first', model: 'faux/faux-1', instructions: 'Follow the instructions.', maxTurns: 3,
    thinkingLevel: 'off', extensions: ['pipal.workspace'], delegates: ['other']
  });
  expect(other.extensions).toEqual([]);
});

it('allows a profile to inherit its model and requires both fields for an explicit choice', async () => {
  const file = join(dir, 'worker.md');
  const source = markdown('worker');
  await writeFile(file, source.replace('provider: faux\nmodel: faux-1\n', ''));
  expect((await loadProfiles(dir))[0].model).toBeUndefined();
  for (const key of ['provider: faux\n', 'model: faux-1\n']) {
    await writeFile(file, source.replace(key, ''));
    await expect(loadProfiles(dir)).rejects.toThrow(/missing or invalid/);
  }
});

it('rejects duplicate IDs and missing profiles', async () => {
  await expect(loadProfiles(dir)).rejects.toThrow('No Markdown profiles');
  for (const name of ['a', 'b']) await writeFile(join(dir, `${name}.md`), markdown('same'));
  await expect(loadProfiles(dir)).rejects.toThrow(/b\.md.*duplicate profile ID/);
});

it.each(['extensions: true', 'extensions: null', 'extensions: [false]', 'extensions: [foo, foo]',
  'optional_extensions: null', 'optional_extensions: [true]', 'extensions: [foo]\noptional_extensions: [foo]',
  'delegates: editor', 'delegates: [editor, editor]', 'delegates: [42]', 'delegates: [invalid/id]',
  'all_enabled_extensions: all', 'all_enabled_extensions: true\nextensions: [foo]',
  'all_enabled_extensions: true\noptional_extensions: [foo]',
  'max_turns: 0', 'thinking_level: unknown', 'extra_field: false'])('rejects invalid fields %s', async field => {
  await writeFile(join(dir, 'bad.md'), markdown('test', field));
  await expect(loadProfiles(dir)).rejects.toThrow('Invalid profile bad.md');
});
