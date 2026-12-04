import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createRuntime } from '@pipal/core';
import { webArtifactsExtension } from '@pipal/core/web-artifacts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createProjectTools } from '../src/project-shell.ts';
import { animations, firstPixel, redBmp } from './image-fixtures.ts';

const docker = vi.hoisted(() => vi.fn<(args: string[]) => Promise<{ stdout: string }>>());
const attach = vi.hoisted(() => vi.fn<(args: string[]) => ChildProcess>());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...actual,
    execFile: Object.assign(() => {}, { [promisify.custom]: (_program: string, args: string[]) => docker(args) }),
    spawn: (program: string, args: string[], options: SpawnOptions) => program === 'docker' ? attach(args) : actual.spawn(program, args, options)
  };
});

const config = { image: 'test-image', volume: 'test-volume' };
const imageId = 'sha256:' + 'a'.repeat(64);
const creates = () => docker.mock.calls.flatMap(([args]) => args[0] === 'create' ? [args] : []);
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pipal-project-files-'));
  const replies: Record<string, string> = { info: '12', image: `linux ${imageId}`, volume: JSON.stringify({
    Name: config.volume, Driver: 'local', Scope: 'local', Options: null, CreatedAt: '2026-11-27T00:00:00Z'
  }) };
  docker.mockReset().mockImplementation(async ([kind]) => ({ stdout: replies[kind] ?? '' }));
  // Run the exact worker from the container's command in a disposable directory. Its request arrives on stdin.
  attach.mockReset().mockImplementation(args => {
    const create = creates().findLast(create => create[2] === args.at(-1))!;
    return spawn(process.execPath, create.slice(create.indexOf('node') + 1), { cwd: root });
  });
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function tools(signal?: AbortSignal) {
  const { coding } = await createProjectTools(config);
  return (name: string, args: object) => coding.tools!.find(tool => tool.name === name)!.execute(args as never, {} as never, { abortSignal: signal } as never);
}

async function run(...calls: ReturnType<typeof fauxToolCall>[]) {
  const { coding } = await createProjectTools(config);
  const runtime = await createRuntime({
    dataDir: join(root, 'data'), extensions: [coding],
    profiles: [{ id: 'developer', name: 'Developer', model: 'faux/faux-1', instructions: '', extensions: [coding.name] }],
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
  expect(creates()).toHaveLength(5);
  for (const create of creates()) {
    expect(create).toContain('--interactive');
    expect(create.slice(create.indexOf(imageId))).toEqual([imageId, '--kill-after=2s', '15s', 'node', '--input-type=module', '-e', expect.stringContaining('process.stdin')]);
  }
  expect(attach.mock.calls.map(([args]) => args.slice(0, 3))).toEqual(Array(5).fill(['start', '--attach', '--interactive']));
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
    profiles: [{ id: 'developer', name: 'Developer', instructions: '', model: 'faux/faux-1', extensions: [coding.name] }],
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
      git(['apply', '--check', filename], clean);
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
    profiles: [{ id: 'developer', name: 'Developer', instructions: '', model: 'faux/faux-1', extensions: [coding.name, webArtifactsExtension.name] }],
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

  const { coding } = await createProjectTools(config);
  const read = coding.tools!.find(tool => tool.name === 'read')!;
  const result = await read.execute({ path: 'screenshot.png' } as never, { agent: async () => ({}) } as never, {} as never);
  const image = result.output?.[0];
  if (image?.type !== 'image') throw new Error('Expected a resized image.');
  const decoded = await loadImage(Buffer.from(image.data, 'base64'));
  expect([decoded.width, decoded.height]).toEqual([2000, 1250]);
});

it.each(animations.filter(([ext]) => ext !== 'png'))('preserves Pi’s passthrough for a small project %s', async (ext, mimeType, data) => {
  const path = `animation.${ext}`;
  await writeFile(join(root, path), Buffer.from(data, 'base64'));
  const { coding } = await createProjectTools(config);
  const read = coding.tools!.find(tool => tool.name === 'read')!;
  const result = await read.execute({ path } as never, { agent: async () => ({}) } as never, {} as never);
  expect(result.output).toEqual([{ type: 'image', mimeType, data }]);
});

it('converts a project BMP to PNG', async () => {
  await writeFile(join(root, 'dot.bmp'), redBmp);

  const { coding } = await createProjectTools(config);
  const read = coding.tools!.find(tool => tool.name === 'read')!;
  const result = await read.execute({ path: 'dot.bmp' } as never, { agent: async () => ({}) } as never, {} as never);
  const image = result.output?.[0];
  if (image?.type !== 'image') throw new Error('Expected a converted BMP.');
  expect(image.mimeType).toBe('image/png');
  expect(await firstPixel(image.data)).toEqual([255, 0, 0, 255]);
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
