import { opendir, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@earendil-works/chord/context';
import { defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { contains } from '@pipal/core/workspace';
import type { CodingEnvironment } from './coding-environment.ts';

export function codingSearch(environment: CodingEnvironment) {
  const exclusions = ['--iglob', '!.git/**'];
  const storage = relative(environment.cwd, environment.dataDir).split(sep).join('/');
  if (contains(environment.cwd, environment.dataDir)) {
    const escaped = storage.replace(/[\\*?\[\]{}]/g, '\\$&');
    exclusions.push('--iglob', `!/${escaped}/**`);
  }
  const path = opt(str({ description: 'Project-relative file or directory. Defaults to the project root.' }));

  async function search(mode: 'find' | 'grep', target: string, pattern: string, glob: string,
    api: ToolExecutionApi, ctx: Context) {
    const checked = await environment.projectPath(target);
    const base = (await stat(checked)).isDirectory() ? checked : dirname(checked);
    const result = await environment.exec([
      process.execPath, '--max-old-space-size=96', fileURLToPath(new URL('../src/project-search.ts', import.meta.url)),
      mode, relative(environment.cwd, checked) || '.', base, storage, pattern, glob, ...exclusions
    ], {
      timeout: 10, inheritEnv: false, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      onOutput: text => api.output(text)
    }, ctx);
    ctx.abortSignal?.throwIfAborted();
    if (!result.ok) throw new Error('Project search failed or timed out.');
    return { isError: result.value.exitCode !== 0 };
  }

  return [
    defineTool({
      name: 'ls',
      description: 'List entries in a project directory.',
      parameters: obj({ path }),
      replay: 'safe',
      outputLimits: { maxLines: 200 },
      async execute({ path = '.' }, api, ctx) {
        const directory = await environment.projectPath(path);
        let visited = 0;
        for await (const entry of await opendir(directory)) {
          ctx.abortSignal?.throwIfAborted();
          if (++visited >= 200) { api.output('Directory listing truncated.\n'); break; }
          if (!entry.isFile() && !entry.isDirectory()) continue;
          const checked = await environment.projectPath(join(directory, entry.name)).catch(() => undefined);
          if (checked) api.output(entry.name + (entry.isDirectory() ? '/\n' : '\n'));
        }
        return {};
      }
    }),
    defineTool({
      name: 'find',
      description: 'Find project files by glob, honoring ripgrep ignore rules.',
      parameters: obj({ pattern: str({ minLength: 1, maxLength: 256, description: 'File glob, for example **/*.ts.' }), path }),
      replay: 'safe',
      outputLimits: { maxLines: 200 },
      execute({ pattern, path = '.' }, api, ctx) {
        return search('find', path, '', pattern, api, ctx);
      }
    }),
    defineTool({
      name: 'grep',
      description: 'Search by ripgrep regex for path:line:excerpt. Directory searches skip ignored files and files over 2 MiB. Specify a file to bypass those filters.',
      parameters: obj({
        pattern: str({ minLength: 1, maxLength: 4096, description: 'Ripgrep regular expression.' }), path,
        glob: opt(str({ minLength: 1, maxLength: 256, description: 'Optional file glob, for example *.ts.' }))
      }),
      replay: 'safe',
      outputLimits: { maxLines: 200 },
      execute({ pattern, path = '.', glob }, api, ctx) {
        return search('grep', path, pattern, glob ?? '', api, ctx);
      }
    })
  ];
}
