import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadAgent } from '../src/agent.ts';

it('loads plain Markdown instructions and rejects empty or missing files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pipal-agent-'));
  try {
    const path = join(dir, 'chat.md');
    await writeFile(path, '\nHelp with the whole task.\n');
    expect(await loadAgent(path)).toEqual({ instructions: 'Help with the whole task.' });
    await writeFile(path, ' \n');
    await expect(loadAgent(path)).rejects.toThrow('must not be empty');
    await expect(loadAgent(join(dir, 'missing.md'))).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
