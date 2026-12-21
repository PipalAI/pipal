import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import { defineExtension, section } from '@earendil-works/pi-durable';
import { createReadTool } from '@earendil-works/pi-durable/tools';
import { contains } from '@pipal/core/workspace';
import { codingEnvironment } from './coding-environment.ts';
import { codingSearch } from './coding-search.ts';
import { projectReadExtensionName } from './extension-names.ts';
import { projectReadParameters } from './project-tool-definitions.ts';

export async function createProjectReadExtension(directory: string, dataDir: string) {
  const [cwd, data, home] = await Promise.all([realpath(directory), realpath(dataDir), realpath(homedir())]);
  if (!(await stat(cwd)).isDirectory() || contains(data, cwd) || contains(cwd, home) || cwd.split(sep).some(part => part.startsWith('.'))) {
    throw new Error('Set extensions.coding_root to a dedicated, visible project directory outside Pipal storage.');
  }
  const environment = codingEnvironment(cwd, data);
  const tool = createReadTool();
  const read: typeof tool = {
    ...tool, parameters: projectReadParameters, replay: 'safe',
    execute(args, api, context) {
      return tool.execute(args, Object.create(api, { env: { value: environment.reader(args.path) } }), context);
    }
  };
  return defineExtension({
    name: projectReadExtensionName,
    sections: [section('host_project', () => 'Read and search inspect a read-only project on the Pipal host, independent of any selected development workspace.')],
    tools: [read, ...codingSearch(environment)]
  });
}
