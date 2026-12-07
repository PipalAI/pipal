import { readFile } from 'node:fs/promises';
import type { AgentConfig } from './contracts.ts';

/** Load the single agent's editable Markdown instructions. */
export async function loadAgent(path: string): Promise<AgentConfig> {
  const instructions = (await readFile(path, 'utf8')).trim();
  if (!instructions) throw new Error('Agent instructions must not be empty.');
  return { instructions };
}
