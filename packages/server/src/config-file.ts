import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parse } from 'smol-toml';

export type ConfigFile = { path: string; parsed: unknown };

export async function readConfigFile(filename = process.env.PIPAL_CONFIG): Promise<ConfigFile> {
  const path = resolve(filename ?? 'config.toml');
  let source = '';
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if (filename !== undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    return { path, parsed: parse(source) };
  } catch {
    throw new Error(`Invalid TOML in ${path}.`);
  }
}
