import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { thinkingLevels, type Profile } from './contracts.ts';

const keys = new Set(['id', 'name', 'model', 'provider', 'extensions', 'optional_extensions', 'all_enabled_extensions', 'delegates', 'max_turns', 'thinking_level']);
const profileId = /^[a-z][a-z0-9_-]{0,63}$/;

function extensionNames(value: unknown = []): string[] {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('expected a list of extension names');
  }
  return value;
}

function parseProfile(markdown: string, enabled: readonly string[]): Profile {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(markdown);
  if (!match) throw new Error('expected YAML frontmatter and Markdown instructions');
  const data = parse(match[1], { maxAliasCount: 0 });
  if (!data || typeof data !== 'object' || Object.keys(data).some(key => !keys.has(key))) {
    throw new Error('invalid profile fields');
  }
  const modelFields = 'model' in data || 'provider' in data ? ['provider', 'model'] : [];
  for (const key of ['id', 'name', ...modelFields]) {
    if (typeof data[key] !== 'string' || !data[key].trim()) throw new Error(`missing or invalid ${key}`);
  }
  if (!profileId.test(data.id)) throw new Error('invalid profile ID');
  const required = extensionNames(data.extensions);
  const optional = extensionNames(data.optional_extensions);
  if (data.all_enabled_extensions !== undefined && typeof data.all_enabled_extensions !== 'boolean') {
    throw new Error('all_enabled_extensions must be a boolean');
  }
  if (new Set([...required, ...optional]).size !== required.length + optional.length) throw new Error('duplicate extension name');
  const extensions = [...required, ...optional.filter(name => enabled.includes(name))];
  if (data.all_enabled_extensions && (required.length || optional.length)) {
    throw new Error('all_enabled_extensions cannot be combined with extension lists');
  }
  const delegates = data.delegates;
  if (delegates !== undefined && (!Array.isArray(delegates)
      || delegates.some(id => typeof id !== 'string' || !profileId.test(id))
      || new Set(delegates).size !== delegates.length)) throw new Error('expected distinct delegate profile IDs');
  if (data.max_turns !== undefined && (!Number.isSafeInteger(data.max_turns) || data.max_turns < 1)) {
    throw new Error('max_turns must be a positive integer');
  }
  if (data.thinking_level !== undefined && !thinkingLevels.includes(data.thinking_level)) throw new Error('invalid thinking_level');
  return {
    id: data.id, name: data.name, ...(data.model && { model: data.provider + '/' + data.model }), extensions, delegates,
    ...(data.all_enabled_extensions !== undefined && { allEnabledExtensions: data.all_enabled_extensions }),
    instructions: match[2].trim(), maxTurns: data.max_turns, thinkingLevel: data.thinking_level
  };
}

export async function loadProfiles(dir: string, enabled: readonly string[] = []): Promise<Profile[]> {
  const profiles = new Map<string, Profile>();
  for (const file of (await readdir(dir)).filter(name => name.endsWith('.md')).sort()) {
    try {
      const profile = parseProfile(await readFile(join(dir, file), 'utf8'), enabled);
      if (profiles.has(profile.id)) throw new Error('duplicate profile ID');
      profiles.set(profile.id, profile);
    } catch (cause) {
      throw new Error(`Invalid profile ${file}: ${cause instanceof Error ? cause.message : cause}`);
    }
  }
  if (!profiles.size) throw new Error(`No Markdown profiles in ${dir}`);
  return [...profiles.values()];
}
