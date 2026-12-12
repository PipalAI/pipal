import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { createRuntime, type PipalRuntime, type RuntimeOptions } from '../src/index.ts';

export function runtimeFixture(defaults: Partial<RuntimeOptions>) {
  const roots: string[] = [];
  const runtimes: PipalRuntime[] = [];
  async function open(options: Partial<RuntimeOptions> = {}) {
    const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'pipal-core-'));
    if (options.dataDir === undefined) roots.push(dataDir);
    const runtime = await createRuntime({ ...defaults, ...options, dataDir });
    runtimes.push(runtime);
    return runtime;
  }
  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) await runtime.close();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  return { open, roots };
}

export function onceIn(ms: number) {
  return { kind: 'once' as const, timezone: 'UTC', localTime: new Date(Date.now() + ms).toISOString().slice(0, -1) };
}
