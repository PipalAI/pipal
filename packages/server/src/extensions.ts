import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Extension } from '@earendil-works/pi-durable';
import { arr, bool, compile, obj, opt, str, unknown } from '@earendil-works/pi-schema';

export function jsonToolResult(value: object) {
  return { output: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

// Keep the largest number of characters or whole records that fit Pi's text
// limit after JSON escaping. Most results need just one serialization.
export function boundedJsonToolResult(length: number, build: (count: number) => object) {
  const maxResultBytes = 50 * 1024;
  const limit = Math.min(length, maxResultBytes);
  const render = (end: number) => jsonToolResult(build(end));
  const fits = (result: ReturnType<typeof render>) => Buffer.byteLength(result.output[0].text) <= maxResultBytes;
  const full = render(limit);
  if (fits(full)) return full;
  let low = 0, high = limit;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(render(mid))) low = mid;
    else high = mid;
  }
  return render(low);
}

const tool = obj({
  name: str({ minLength: 1 }),
  description: str({ minLength: 1 }),
  parameters: unknown(),
  execute: unknown()
}, { open: true });
export type ExtensionFetch = (request: Request, path: string) => Response | Promise<Response>;
type HostModule = Extension & { fetch?: ExtensionFetch };
const extension = compile(obj({
  name: str(),
  namespace: opt(obj({ name: str({ minLength: 1 }), description: str(), instructions: opt(str()) })),
  sections: opt(arr(obj({ key: str({ minLength: 1 }), tag: opt(bool()), render: unknown() }), { minItems: 1 })),
  tools: opt(arr(tool, { minItems: 1 })),
  fetch: opt(unknown())
}));

export async function loadExtensionModules(modules: readonly { name: string; file: string }[], dataDir: string): Promise<HostModule[]> {
  const extensions: HostModule[] = [];
  for (const { name, file } of modules) {
    try {
      let exported = (await import(pathToFileURL(file).href)).default;
      // A module that keeps its own data exports a function and receives a private directory for it.
      if (typeof exported === 'function') {
        const dir = join(dataDir, 'extensions', name);
        if (basename(dir) !== name) throw new Error('Use a name without slashes or dot segments for an extension that stores data.');
        await mkdir(dir, { mode: 0o700, recursive: true });
        exported = await exported({ dataDir: dir });
      }
      if (!extension.check(exported)) {
        throw new Error(extension.errors(exported).map(({ path, message }) => `${path} ${message}`).join(', '));
      }
      if ((exported.fetch !== undefined && typeof exported.fetch !== 'function')
          || exported.sections?.some(section => typeof section.render !== 'function')
          || exported.tools?.some(({ parameters, execute }) => typeof parameters !== 'object'
            || parameters === null || Array.isArray(parameters) || typeof execute !== 'function')) {
        throw new Error('Expected tool parameter objects and functions for execute, render and fetch.');
      }
      if (!exported.tools && !exported.sections && !exported.fetch) {
        throw new Error('Provide tools, prompt sections or a request handler.');
      }
      const loaded = exported as HostModule;
      if (loaded.name !== name) throw new Error(`Expected the exported name to be ${name}.`);
      extensions.push(loaded);
    } catch (cause) {
      throw new Error(`Could not load extension ${name} from ${file}: ${cause instanceof Error ? cause.message : cause}`, { cause });
    }
  }
  return extensions;
}
