import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { vi } from 'vitest';

type Options = { timeout?: number; signal?: AbortSignal };
export const docker = vi.fn<(args: string[], options?: Options) => Promise<{ stdout: string }>>();
export const attach = vi.fn<(args: string[]) => ChildProcess>();
export const creates = () => docker.mock.calls.flatMap(([args]) => args[0] === 'create' ? [args] : []);
export const config = { image: 'test-image', volume: 'test-volume' };
export const imageId = 'sha256:' + 'a'.repeat(64);

const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const execFile = (program: string, args: string[], options?: Options) => {
  if (program !== 'docker') throw new Error('Unexpected executable: ' + program);
  return docker(args, options);
};
export const childProcess = {
  ...actual,
  execFile: Object.assign(() => {}, { [promisify.custom]: execFile }),
  spawn: (program: string, args: string[], options: SpawnOptions) => program === 'docker' ? attach(args) : actual.spawn(program, args, options)
};

const replies: Record<string, string> = { info: '12', image: `linux ${imageId}`, volume: JSON.stringify({
  Name: config.volume, Driver: 'local', Scope: 'local', Options: null, CreatedAt: '2026-11-27T00:00:00Z'
}) };
export async function engine(args: string[]) {
  if (args[0] === 'inspect') {
    const create = creates().findLast(create => create[2] === args.at(-1))!;
    return { stdout: create[create.indexOf('--mount') + 1].split('volume-subpath=')[1] };
  }
  return { stdout: replies[args[0]] ?? '' };
}

// Only the exact Node worker from the container command runs, using a disposable directory as /workspace.
export async function mockWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'pipal-project-files-'));
  docker.mockReset().mockImplementation(engine);
  attach.mockReset().mockImplementation(args => {
    const create = creates().findLast(create => create[2] === args.at(-1))!;
    const node = create.indexOf('node');
    if (node < 0) throw new Error('Expected a project worker.');
    return actual.spawn(process.execPath, create.slice(node + 1), { cwd: root });
  });
  return root;
}
