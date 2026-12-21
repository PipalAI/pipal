import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { link, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createRuntime } from '@pipal/core';
import { webArtifactsExtension } from '@pipal/core/web-artifacts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createProjectTools } from '../src/project-shell.ts';
import { animations, firstPixel, redBmp } from './image-fixtures.ts';
import { attach, config, creates, docker, imageId, mockWorkspace } from './fixtures/docker.ts';

vi.mock('node:child_process', async () => (await import('./fixtures/docker.ts')).childProcess);

let root: string;
beforeEach(async () => { root = await mockWorkspace(); });
afterEach(() => rm(root, { recursive: true, force: true }));

async function tools(signal?: AbortSignal) {
  const { coding } = await createProjectTools(config);
  const api = { agent: async () => ({}) };
  return (name: string, args: object) => coding.tools!.find(tool => tool.name === name)!.execute(args as never, api as never, { abortSignal: signal } as never);
}

async function run(...calls: ReturnType<typeof fauxToolCall>[]) {
  const { coding } = await createProjectTools(config);
  const runtime = await createRuntime({
    dataDir: join(root, 'data'), extensions: [coding],
    agent: { instructions: '', model: 'faux/faux-1' },
    mockResponse: ctx => {
      const call = calls[ctx.messages.filter(msg => msg.role === 'toolResult').length];
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Change the demo.', 'files');
    for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) {
      if (state.status !== 'running') return state.messages.filter(msg => msg.role === 'tool');
    }
    throw new Error('Project file tools did not finish.');
  } finally { await runtime.close(); }
}

it('runs read, edit and write in the worker and sends the request over stdin', async () => {
  const results = await run(
    fauxToolCall('write', { path: 'src/demo.txt', content: 'before\n' }),
    fauxToolCall('edit', { path: 'src/demo.txt', edits: [{ oldText: 'before', newText: 'after' }] }),
    fauxToolCall('read', { path: 'src/demo.txt' }),
    fauxToolCall('write', { path: '../outside.txt', content: 'unexpected' })
  );
  expect(results.map(msg => msg.failed), results.map(msg => msg.text).join('\n')).toEqual([false, false, false, true]);
  expect(results[2].text.trim()).toBe('after');
  expect(results[3].text).toContain('Choose a file inside the project, outside .git.');
  expect(await readFile(join(root, 'src/demo.txt'), 'utf8')).toBe('after\n');
  expect(creates()).toHaveLength(4);
  for (const create of creates()) {
    expect(create).toContain('--interactive');
    expect(create.slice(create.indexOf(imageId))).toEqual([imageId, '--kill-after=2s', '15s', 'node', '--input-type=module', '-e', expect.stringContaining('process.stdin')]);
  }
  expect(attach.mock.calls.map(([args]) => args.slice(0, 3))).toEqual(Array(4).fill(['start', '--attach', '--interactive']));
});

it('delivers immutable workspace files, including an applicable Git patch, through the authenticated chat', async () => {
  const filename = 'corrección.patch';
  const updated = 'pi now keeps the trailing newline.\n';
  const git = (args: string[], cwd = root) => execFileSync('git', args, { cwd });
  await writeFile(join(root, 'demo.txt'), 'before\n');
  git(['init', '--quiet']);
  git(['add', 'demo.txt']);
  await writeFile(join(root, 'demo.txt'), updated);
  const patch = git(['diff', '--binary', '--', 'demo.txt']);
  await writeFile(join(root, filename), patch);
  const blob = Buffer.from([0xff, 0, 0x80, 10]);
  await writeFile(join(root, 'blob.bin'), blob);
  await symlink(join(root, filename), join(root, 'linked.patch'));
  await link(join(root, 'blob.bin'), join(root, 'hard-link.bin'));
  await writeFile(join(root, 'large.bin'), Buffer.alloc(512 * 1024 + 1));
  const paths = [filename, 'linked.patch', '.git/config', '../outside', 'hard-link.bin', 'large.bin', 'real.bin'];
  await writeFile(join(root, 'real.bin'), blob);

  const { coding } = await createProjectTools(config);
  const dataDir = join(root, 'store');
  let runtime = await createRuntime({
    dataDir, extensions: [coding],
    agent: { instructions: '', model: 'faux/faux-1' },
    mockResponse: ctx => {
      const path = paths[ctx.messages.filter(msg => msg.role === 'toolResult').length];
      return path ? fauxAssistantMessage(fauxToolCall('publish_file', { path }), { stopReason: 'toolUse' }) : fauxAssistantMessage('Published.');
    }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Publish these files.', 'publish');
    for await (const state of runtime.watch(id, AbortSignal.timeout(8000))) {
      if (state.status === 'running') continue;
      expect(state.messages.filter(msg => msg.name === 'publish_file').map(msg => msg.failed)).toEqual([false, true, true, true, true, true, false]);
      const files = state.messages.flatMap(msg => msg.artifact ?? []);
      expect(files.map(ref => [ref.kind, ref.title])).toEqual([['file', filename], ['file', 'real.bin']]);
      await rm(join(root, filename));
      await writeFile(join(root, 'real.bin'), 'this changed after publication');
      await runtime.close();
      runtime = await createRuntime({ dataDir });
      const token = 'project-file-test', origin = 'https://pipal.test';
      const app = createApp({ dataDir, runtime, origin, token });
      const api = origin + '/api/v1';
      const session = await app.request(api + '/session', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
      const Cookie = session.headers.get('set-cookie')!.split(';')[0];
      const route = (artifact: string, chat = id) => api + `/conversations/${chat}/artifacts/${artifact}`;
      const url = route(files[0].id);
      expect((await app.request(url + '/download')).status).toBe(401);
      expect((await app.request(route(files[0].id, (await runtime.create()).id) + '/download', { headers: { Cookie } })).status).toBe(404);
      expect((await app.request(url + '/preview', { headers: { Cookie, 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(404);
      const response = await app.request(url + '/download', { headers: { Cookie } });
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Disposition')).toContain("filename*=UTF-8''" + encodeURIComponent(filename));
      expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
      const downloaded = Buffer.from(await response.arrayBuffer());
      expect(downloaded).toEqual(patch);
      const binary = await app.request(route(files[1].id) + '/download', { headers: { Cookie } });
      expect(Buffer.from(await binary.arrayBuffer())).toEqual(blob);
      const clean = join(root, 'clean');
      await mkdir(clean);
      git(['init', '--quiet'], clean);
      await writeFile(join(clean, 'demo.txt'), 'before\n');
      await writeFile(join(clean, filename), downloaded);
      git(['apply', filename], clean);
      expect(await readFile(join(clean, 'demo.txt'), 'utf8')).toBe(updated);
      return;
    }
    throw new Error('The publish run did not finish.');
  } finally { await runtime.close(); }
});

it('updates a published file while preserving both versions and checking revision ownership and kind', async () => {
  const { coding } = await createProjectTools(config);
  const path = 'change.patch';
  let call = fauxToolCall('publish_file', { path });
  const runtime = await createRuntime({
    dataDir: join(root, 'store'), extensions: [coding, webArtifactsExtension],
    agent: { instructions: '', model: 'faux/faux-1' },
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Published.') : fauxAssistantMessage(call, { stopReason: 'toolUse' })
  });
  async function run(id: string) {
    await runtime.submit(id, 'Publish.', crypto.randomUUID());
    for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) {
      if (state.status !== 'running') return state.messages;
    }
    throw new Error('The publish run did not finish.');
  }
  try {
    const { id } = await runtime.create();
    await writeFile(join(root, path), 'original');
    const original = (await run(id)).find(msg => msg.artifact)?.artifact;
    expect(original).toMatchObject({ kind: 'file', title: path });
    await writeFile(join(root, path), 'corrected');
    call = fauxToolCall('publish_file', { path, revises: original!.id });
    const versions = (await run(id)).flatMap(msg => msg.artifact ?? []);
    expect(versions).toEqual([original, { kind: 'file', title: path, conversationId: id, id: expect.any(String), revises: original!.id }]);
    for (const [index, text] of ['original', 'corrected'].entries()) {
      expect(await runtime.downloadArtifact(id, versions[index].id)).toMatchObject({ title: path, base64: Buffer.from(text).toString('base64') });
    }
    const other = await runtime.create();
    const denied = await run(other.id);
    expect(denied.find(msg => msg.name === 'publish_file')).toMatchObject({ failed: true });
    expect(denied.some(msg => msg.artifact)).toBe(false);

    call = fauxToolCall('publish_web_artifact', { title: 'Demo', html: '<p>Hello</p>' });
    const demo = (await run(id)).flatMap(msg => msg.artifact ?? []).at(-1)!;
    call = fauxToolCall('publish_file', { path, revises: demo.id });
    const wrongKind = await run(id);
    expect(wrongKind.filter(msg => msg.name === 'publish_file').at(-1)).toMatchObject({ failed: true });
    expect(wrongKind.flatMap(msg => msg.artifact ?? [])).toHaveLength(3);
  } finally { await runtime.close(); }
});

it('rejects invalid read ranges before opening a file and accepts a corrected page', async () => {
  await writeFile(join(root, 'notes.txt'), '🎵\r\nsecond\nthird');
  const page = (args: Record<string, number>) => fauxToolCall('read', { path: 'notes.txt', ...args });
  const results = await run(page({ start_line: 2 }), page({ limit: -1 }), page({ limit: 0 }),
    page({ offset: 0 }), page({ offset: 1.5 }), page({ offset: 2 ** 53 }), page({ offset: 2, limit: 1 }));
  expect(results.map(result => result.failed)).toEqual([true, true, true, true, true, true, false]);
  expect(creates()).toHaveLength(1);
  expect(results.at(-1)?.text).toMatch(/^second[\s\S]*Use offset=3 to continue/);
});

it('keeps binary and invalid UTF-8 bytes out of read results while preserving valid Unicode', async () => {
  await writeFile(join(root, 'cache.db'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(64 * 1024)]));
  await writeFile(join(root, 'latin.txt'), Buffer.from('El Niño', 'latin1'));
  await writeFile(join(root, 'unicode.txt'), '\uFEFFEl Niño ☃ �');
  const results = await run(...['cache.db', 'latin.txt', 'unicode.txt'].map(path => fauxToolCall('read', { path })));
  expect(results.map(result => result.failed)).toEqual([true, true, false]);
  for (const result of results.slice(0, 2)) {
    expect(result.text).toContain('Binary or non-UTF-8');
    expect(result.text).not.toMatch(/SQLite|Ni�o|\0/);
  }
  expect(results[2].text).toBe('El Niño ☃ �');
  expect(creates()).toHaveLength(3);
});

it('reads like Pi: truncation notices with continuation offsets, an error past the end, and images', async () => {
  await writeFile(join(root, 'data.csv'), Array.from({ length: 3000 }, (_, index) => `row ${index + 1}`).join('\n') + '\n');
  await writeFile(join(root, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  const results = await run(
    fauxToolCall('read', { path: 'data.csv' }),
    fauxToolCall('read', { path: 'data.csv', offset: 2995, limit: 3 }),
    fauxToolCall('read', { path: 'data.csv', offset: 5000 }),
    fauxToolCall('read', { path: 'dot.png' })
  );
  expect(results.map(msg => msg.failed)).toEqual([false, false, true, false]);
  expect(results[0].text).toMatch(/row 2000\n[\s\S]*Showing lines 1-2000 of 3001\. Use offset=2001 to continue\./);
  expect(results[0].text).not.toContain('row 2001');
  expect(results[1].text).toMatch(/row 2995\nrow 2996\nrow 2997\n[\s\S]*4 more lines in file\. Use offset=2998 to continue\./);
  expect(results[2].text).toContain('Offset 5000 is beyond end of file (3001 lines total)');
  expect(results[3].text).toContain('Read image file [image/png].');
});

it('resizes a project PNG that exceeds the default model dimensions', async () => {
  const canvas = createCanvas(2880, 1800);
  const ctx = canvas.getContext('2d');
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await writeFile(join(root, 'screenshot.png'), canvas.toBuffer('image/png'));

  const call = await tools();
  const result = await call('read', { path: 'screenshot.png' });
  const image = result.output?.[0];
  if (image?.type !== 'image') throw new Error('Expected a resized image.');
  const decoded = await loadImage(Buffer.from(image.data, 'base64'));
  expect([decoded.width, decoded.height]).toEqual([2000, 1250]);
});

it.each(animations.filter(([ext]) => ext !== 'png'))('preserves Pi’s passthrough for a small project %s', async (ext, mimeType, data) => {
  const path = `animation.${ext}`;
  await writeFile(join(root, path), Buffer.from(data, 'base64'));
  const call = await tools();
  const result = await call('read', { path });
  expect(result.output).toEqual([{ type: 'image', mimeType, data }]);
});

it('converts a project BMP to PNG', async () => {
  await writeFile(join(root, 'dot.bmp'), redBmp);

  const call = await tools();
  const result = await call('read', { path: 'dot.bmp' });
  const image = result.output?.[0];
  if (image?.type !== 'image') throw new Error('Expected a converted BMP.');
  expect(image.mimeType).toBe('image/png');
  expect(await firstPixel(image.data)).toEqual([255, 0, 0, 255]);
});

it('rejects a near match before writing any part of a batch and points to the line for an exact retry', async () => {
  const path = 'dates.md';
  const before = '\uFEFF“start”  \r\n“Date” — Q1–2025  \r\n';
  await writeFile(join(root, path), before);
  const edit = (oldText: string) => fauxToolCall('edit', { path, edits: [
    { oldText: 'start', newText: 'finish' }, { oldText, newText: 'Q2-2025' }
  ] });
  const [miss] = await run(edit('Q1-2025'));
  expect(miss.failed).toBe(true);
  expect(miss.text).toMatch(/edits\[1\].*exact.*line 2/);
  expect(creates()).toHaveLength(1);
  expect(await readFile(join(root, path), 'utf8')).toBe(before);
  const call = await tools();
  const result = await call('edit', { path, edits: [
    { oldText: 'start”  \n“Date” — Q1–2025', newText: 'finish”  \n“Date” — Q2-2025' }
  ] });
  expect(result.output).toEqual([{ type: 'text', text: 'Successfully replaced 1 block(s) in dates.md.' }]);
  expect(creates()).toHaveLength(2);
  expect(await readFile(join(root, path), 'utf8')).toBe('\uFEFF“finish”  \r\n“Date” — Q2-2025  \r\n');
});

it('counts overlapping exact occurrences and distinguishes typography when checking uniqueness', async () => {
  const path = 'text.md';
  await writeFile(join(root, path), 'banana\nQ1–2025\nQ1-2025\n');
  const call = await tools();
  const edit = (oldText: string) => call('edit', { path, edits: [{ oldText, newText: 'done' }] });
  await expect(edit('ana')).rejects.toThrow('unique');
  await edit('Q1-2025');
  expect(await readFile(join(root, path), 'utf8')).toBe('banana\nQ1–2025\ndone\n');
});

it.each(['one\r\ntwo\n', 'one\ntwo\r\n', 'one\rtwo\r'])('avoids silently changing line endings in %j', async before => {
  const path = 'mixed.md';
  await writeFile(join(root, path), before);
  const call = await tools();
  await expect(call('edit', { path, edits: [{ oldText: 'one', newText: 'edited' }] })).rejects.toThrow('line endings');
  expect(await readFile(join(root, path), 'utf8')).toBe(before);
  expect(creates()).toHaveLength(1);
});

it('preserves Unicode, tabs, trailing spaces and the last line while swapping original spans', async () => {
  const path = 'swap.txt';
  await writeFile(join(root, path), '\uFEFFhead\r\n“x”\u00a0\t  \r\nﬁ–y\t\r\ntail');
  const call = await tools();
  await call('edit', { path, edits: [{ oldText: 'y', newText: 'x' }, { oldText: 'x', newText: 'y' }] });
  expect(await readFile(join(root, path), 'utf8')).toBe('\uFEFFhead\r\n“y”\u00a0\t  \r\nﬁ–x\t\r\ntail');
});

it('rejects intersecting spans and replacements that would only match after another edit', async () => {
  const path = 'overlap.txt';
  await writeFile(join(root, path), 'abcde');
  const call = await tools();
  const edit = (oldText: string) => call('edit', { path, edits: [{ oldText: 'cde', newText: 'xyz' }, { oldText, newText: '' }] });
  await expect(edit('abc')).rejects.toThrow('overlap');
  await expect(edit('xyz')).rejects.toThrow('edits[1]');
  expect(creates()).toHaveLength(2);
  expect(await readFile(join(root, path), 'utf8')).toBe('abcde');
});

it('does not consume the next newline when a limited read ends halfway through CRLF', async () => {
  const path = 'partial.txt';
  const before = '\uFEFFa\r\nb\r\nc';
  await writeFile(join(root, path), before);
  const call = await tools();
  const line = await call('read', { path, offset: 2, limit: 1 });
  expect(line).toMatchObject({ structuredOutput: 'b\r' });
  const edit = (oldText: string) => call('edit', { path, edits: [{ oldText, newText: 'BB' }] });
  await expect(edit('b\r')).rejects.toThrow('CR');
  expect(await readFile(join(root, path), 'utf8')).toBe(before);
  await edit('b');
  expect(await readFile(join(root, path), 'utf8')).toBe('\uFEFFa\r\nBB\r\nc');
});

it('rejects non-text replacements and partial Unicode characters before a write', async () => {
  const path = 'text.txt';
  await writeFile(join(root, path), 'a😀b');
  const call = await tools();
  for (const [oldText, newText] of [['\uD83D', 'x'], ['a', '\uD83D'], ['a', '\0'], ['a', 'x\ry']]) {
    await expect(call('edit', { path, edits: [{ oldText, newText }] })).rejects.toThrow();
  }
  expect(creates()).toHaveLength(4);
  expect(await readFile(join(root, path), 'utf8')).toBe('a😀b');
});

it('targets the literal project path even when Pi would fold it into a different name', async () => {
  const call = await tools();
  const other = join(root, 'test file');
  await writeFile(other, 'one');
  for (const path of ['test\u00a0file', '@test file']) {
    await writeFile(join(root, path), 'one');
    await call('edit', { path, edits: [{ oldText: 'one', newText: 'two' }] });
    expect(await readFile(other, 'utf8')).toBe('one');
    expect(await readFile(join(root, path), 'utf8')).toBe('two');
    await call('write', { path, content: 'three' });
    expect(await call('read', { path })).toMatchObject({ structuredOutput: 'three' });
    expect(await readFile(other, 'utf8')).toBe('one');
  }
});

it('accepts a 512 KiB replacement even when both strings expand sixfold on stdin', async () => {
  const path = 'escaped.txt';
  const oldText = '\x01'.repeat(512 * 1024), newText = '\x02'.repeat(512 * 1024);
  await writeFile(join(root, path), oldText);
  const call = await tools();
  await call('edit', { path, edits: [{ oldText, newText }] });
  expect(await readFile(join(root, path), 'utf8')).toBe(newText);
  expect(creates()).toHaveLength(1);
});

it('keeps Pi argument repair for legacy and stringified edit calls', async () => {
  const path = 'shapes.txt';
  await writeFile(join(root, path), 'abc');
  const results = await run(
    fauxToolCall('edit', { path, oldText: 'a', newText: 'A' }),
    fauxToolCall('edit', { path, edits: { oldText: 'b', newText: 'B' } }),
    fauxToolCall('edit', { path, edits: JSON.stringify([{ oldText: 'c', newText: 'C' }]) })
  );
  expect(results.map(msg => msg.failed)).toEqual([false, false, false]);
  expect(await readFile(join(root, path), 'utf8')).toBe('ABC');
});

it('writes and edits files up to 512 KiB with the content kept out of the command line', async () => {
  const call = await tools();
  const content = 'x'.repeat(300 * 1024) + '\nend\n';
  await call('write', { path: 'big.txt', content });
  await call('edit', { path: 'big.txt', edits: [{ oldText: 'end', newText: 'done' }] });
  expect(await readFile(join(root, 'big.txt'), 'utf8')).toBe('x'.repeat(300 * 1024) + '\ndone\n');
  expect(creates().flat().some(arg => arg.includes('xxxx'))).toBe(false);
  const launched = creates().length;
  await expect(call('write', { path: 'huge.txt', content: 'x'.repeat(512 * 1024 + 1) })).rejects.toThrow('512 KiB write limit');
  expect(creates()).toHaveLength(launched);
});

it('rejects linked directories and files when writing into a nested project', async () => {
  const call = await tools();
  const write = (path: string) => call('write', { path, content: 'changed' });
  await write('src/nested/ordinary.txt');
  await symlink(join(root, 'src/nested'), join(root, 'alias'), 'dir');
  await link(join(root, 'src/nested/ordinary.txt'), join(root, 'src/nested/linked.txt'));
  await expect(write('alias/other.txt')).rejects.toThrow('without symbolic or hard links');
  await expect(write('src/nested/linked.txt')).rejects.toThrow('without symbolic or hard links');
});

it('finds files like Pi, reports a missing one after one container, and edits only UTF-8 text', async () => {
  const call = await tools();
  await expect(call('read', { path: 'missing.txt' })).rejects.toThrow('Project file not found.');
  expect(creates()).toHaveLength(1);
  await writeFile(join(root, 'it’s.txt'), 'curly\n');
  expect(await call('read', { path: "it's.txt" })).toMatchObject({ structuredOutput: 'curly\n' });
  await writeFile(join(root, 'blob.bin'), Buffer.from([0x61, 0xff, 0x00, 0x62]));
  await expect(call('edit', { path: 'blob.bin', edits: [{ oldText: 'a', newText: 'c' }] })).rejects.toThrow('Use a UTF-8 text file.');
});

it('includes the worker stderr in file errors and blames the image only for a missing node', async () => {
  const exit = (code: number, stderr: string) => attach.mockImplementationOnce(() =>
    spawn(process.execPath, ['-e', `process.stderr.write(${JSON.stringify(stderr)}); process.exit(${code})`]));
  const call = await tools();
  exit(127, "timeout: failed to run command 'node': No such file or directory\n");
  await expect(call('read', { path: 'a.txt' })).rejects.toThrow(
    "The project image cannot run node: timeout: failed to run command 'node': No such file or directory. Install Node.js in the image.");
  exit(1, "[FATAL tini (7)] exec /usr/bin/timeout failed: No such file or directory\n");
  await expect(call('write', { path: 'a.txt', content: 'a' })).rejects.toThrow(
    /^Project file operation failed with exit code 1: \[FATAL tini \(7\)\] exec \/usr\/bin\/timeout failed: No such file or directory$/);
});

it('kills a stopped file operation and removes its container', async () => {
  const stop = new AbortController();
  let worker: ChildProcess | undefined;
  attach.mockImplementationOnce(() => {
    worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)']);
    worker.once('spawn', () => stop.abort());
    return worker;
  });
  const call = await tools(stop.signal);
  await expect(call('read', { path: 'a.txt' })).rejects.toThrow(/abort/i);
  expect(worker?.signalCode).toBe('SIGKILL');
  expect(docker.mock.calls.at(-1)?.[0]).toEqual(['rm', '--force', '--volumes', creates()[0][2]]);
});
