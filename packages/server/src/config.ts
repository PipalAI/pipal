import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, posix, resolve } from 'node:path';
import { arr, bool, compile, int, map, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import { parse } from 'smol-toml';
import { developmentProjectName, hostedSearchExtensionName } from '@pipal/core/contracts';
import { webArtifactsExtension } from '@pipal/core/web-artifacts';
import { codemodeExtensionName, mcpExtensionPrefix, projectCodingName, projectReadExtensionName, projectShellName, publicWebExtensionName } from './extension-names.ts';
import type { McpServer } from './mcp-config.ts';
import { clockExtension } from './clock.ts';

const pathString = str({ pattern: '\\S' });
const workspaceExtensions: readonly string[] = [projectCodingName, projectShellName];
const defaultExtensions = [
  'pipal.delegate', 'pipal.routines', 'pipal.system-diagnostics', webArtifactsExtension.name, clockExtension.name,
  hostedSearchExtensionName, publicWebExtensionName, ...workspaceExtensions
];
const extensionName = (name: string) => name === 'pipal.project-shell' ? projectShellName : name;
const settings = compile(obj({
  server: opt(obj({
    host: opt(oneOf(['127.0.0.1', '::1'])),
    port: opt(int({ minimum: 1, maximum: 65535 })),
    origin: opt(str({ format: 'url' })),
    auth: opt(oneOf(['token', 'passkey']))
  })),
  storage: opt(obj({ data_dir: opt(pathString) })),
  telegram: opt(obj({
    routine_channel: opt(union([
      str({ pattern: '^(?:@[A-Za-z0-9_]+|-[1-9][0-9]*)$' }), int({ minimum: Number.MIN_SAFE_INTEGER, maximum: -1 })
    ])),
    dm_user_id: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }))
  })),
  runtime: opt(obj({
    max_concurrent_runs: opt(int({ minimum: 1, maximum: 16 })),
    max_turns: opt(int({ minimum: 1, maximum: 100 })),
    worker_max_turns: opt(int({ minimum: 1, maximum: 500 })),
    worker_timeout_ms: opt(int({ minimum: 1000, maximum: 3_600_000 })),
    run_timeout_ms: opt(int({ minimum: 1000, maximum: 3_600_000 })),
    openai_model: opt(pathString),
    deepseek_model: opt(pathString)
  })),
  agent: opt(obj({ instructions: opt(pathString) })),
  mcp: opt(obj({ config: pathString })),
  extensions: opt(obj({
    enabled: opt(arr(pathString, { uniqueItems: true })),
    add: opt(arr(pathString, { uniqueItems: true })),
    disabled: opt(arr(pathString, { uniqueItems: true })),
    modules: opt({ ...map(pathString), propertyNames: pathString }),
    workspace_root: opt(pathString),
    coding_root: opt(pathString),
    development_workspace: opt(obj({
      host: str({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9.:-]*$' }),
      user: opt(str({ pattern: '^[a-z_][a-z0-9_-]*$' })),
      ssh_config: opt(pathString),
      projects_root: opt(pathString),
      projects: opt({ ...map(pathString), minProperties: 1, propertyNames: str({ pattern: developmentProjectName.source }) })
    })),
    project_shell: opt(obj({
      image: str({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$' }),
      volume: str({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$' }),
      allow_git_clone: opt(bool())
    }))
  }))
}), { formats: { ...formats, url: value => URL.canParse(value) } });

export async function loadConfig(filename = process.env.PIPAL_CONFIG) {
  const path = resolve(filename ?? 'config.toml');
  let source = '';
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if (filename !== undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let parsed: unknown;
  try {
    parsed = parse(source);
  } catch {
    throw new Error(`Invalid TOML in ${path}.`);
  }
  const invalid = (issues: string) => new Error(`Invalid Pipal configuration in ${path}: ${issues}`);
  if (!settings.check(parsed)) {
    throw invalid(settings.errors(parsed).map(({ path, message }) =>
      path.split('/').slice(1).map(key => key.replaceAll('~1', '/').replaceAll('~0', '~')).join('.') + ' ' + message
    ).join(', '));
  }

  const host = parsed.server?.host ?? '127.0.0.1';
  const port = parsed.server?.port ?? 8080;
  const localOrigin = `http://${host === '::1' ? '[::1]' : host}:${port}`;
  const origin = new URL(parsed.server?.origin ?? localOrigin);
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/'
      || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) {
    throw new Error('server.origin must be an HTTPS origin or a local HTTP origin, without a path or credentials.');
  }
  const authMode = parsed.server?.auth ?? 'token';
  if (authMode === 'passkey' && (isIP(origin.hostname) || origin.hostname.startsWith('[') || origin.hostname.endsWith('.'))) {
    throw new Error('Passkeys require server.origin to use localhost or an HTTPS hostname.');
  }
  const root = dirname(path);
  const dev = parsed.extensions?.development_workspace;
  if (dev && parsed.extensions?.project_shell) throw invalid('Choose either extensions.development_workspace or extensions.project_shell.');
  if (dev) {
    const roots = Object.values(dev.projects ?? {});
    if (!dev.projects_root && !roots.length) throw invalid('Set development_workspace.projects_root or configure a named project.');
    const paths = dev.projects_root ? [...roots, dev.projects_root] : roots;
    if (new Set(roots).size !== roots.length || paths.some(dir => !posix.isAbsolute(dir) || dir !== posix.resolve(dir) || dir.includes('\0'))) {
      throw invalid('Development projects require distinct canonical absolute Linux directory paths.');
    }
  }
  const selection = parsed.extensions;
  if (selection?.enabled !== undefined && (selection.add !== undefined || selection.disabled !== undefined)) {
    throw invalid('Use extensions.add and extensions.disabled to customize defaults, or extensions.enabled as a strict allowlist; do not combine them.');
  }
  function names(key: 'enabled' | 'add' | 'disabled') {
    const list = selection?.[key]?.map(name => name.trim());
    if (list && new Set(list.map(name => key === 'enabled' ? name : extensionName(name))).size !== list.length) {
      throw invalid(`extensions.${key} Duplicate extension name`);
    }
    return list;
  }
  const allowlist = names('enabled');
  const additions = names('add') ?? [];
  const disabled = new Set((names('disabled') ?? []).map(extensionName));
  for (const name of additions) {
    if (disabled.has(extensionName(name))) throw invalid(`Extension ${name} appears in both extensions.add and extensions.disabled.`);
  }
  const enabled = (allowlist ?? [...new Set([...defaultExtensions, ...additions])])
    .filter(name => !disabled.has(extensionName(name)));
  const entries = Object.entries(parsed.extensions?.modules ?? {});
  const modules = new Map(entries.map(([name, file]) => [name.trim(), file.trim()]));
  if (modules.size !== entries.length) throw invalid('extensions.modules Duplicate extension name');
  const builtins = new Set([
    'pipal.workspace', 'pipal.delegate', 'pipal.routines', 'pipal.system-diagnostics', codemodeExtensionName,
    projectReadExtensionName, webArtifactsExtension.name, hostedSearchExtensionName, publicWebExtensionName, clockExtension.name,
    ...workspaceExtensions, 'pipal.powershell', 'pipal.project-shell'
  ]);
  for (const name of disabled) {
    if (!builtins.has(name) && !modules.has(name) && !(parsed.mcp && /^mcp\.[A-Za-z0-9_-]+$/.test(name))) {
      throw invalid(`Unknown extension ${name} in extensions.disabled.`);
    }
  }
  for (const name of modules.keys()) {
    if (builtins.has(name)) throw new Error(`Cannot replace built-in extension ${name}.`);
    if (parsed.mcp && name.startsWith(mcpExtensionPrefix)) {
      throw new Error('extensions.modules cannot use the mcp. prefix when [mcp] is configured.');
    }
  }
  const mcpNames = parsed.mcp ? enabled.filter(name => name.startsWith(mcpExtensionPrefix)) : [];
  const mcpServers: McpServer[] = parsed.mcp && mcpNames.length
    ? await (await import('./mcp-config.ts')).loadMcpConfig(resolve(root, parsed.mcp.config.trim()),
      mcpNames.map(name => name.slice(mcpExtensionPrefix.length)))
    : [];
  const enabledMcp = new Set(mcpServers.map(server => mcpExtensionPrefix + server.name));
  const projectShell = parsed.extensions?.project_shell;
  const enabledExtensions = [...new Set(enabled.flatMap(name => {
    if (parsed.mcp && name.startsWith(mcpExtensionPrefix) && !enabledMcp.has(name)) return [];
    if (name === 'pipal.powershell') {
      console.warn('Ignored pipal.powershell: use pipal.coding and pipal.bash with a location enabled in Project workspace settings.');
      return [];
    }
    return [extensionName(name)];
  }))];
  const projectToolsEnabled = enabledExtensions.some(name => workspaceExtensions.includes(name));
  // The configured backend is available to Settings; opening a location still requires an explicit save.
  if (projectShell && !projectToolsEnabled) {
    console.warn('Ignored extensions.project_shell: pipal.coding and pipal.bash are disabled. Enable at least one to make Docker available in Settings.');
  }
  const extensionModules = enabledExtensions.flatMap(name => {
    if (builtins.has(name) || enabledMcp.has(name)) return [];
    const file = modules.get(name);
    if (!file) throw new Error(`Unknown extension ${name}. Set its path in extensions.modules.`);
    return [{ name, file: resolve(root, file) }];
  });
  const workspaceEnabled = enabled.includes('pipal.workspace');
  const workspace = parsed.extensions?.workspace_root?.trim();
  if (workspaceEnabled && !workspace) throw new Error('Set extensions.workspace_root when enabling pipal.workspace.');
  const project = parsed.extensions?.coding_root?.trim();
  if (enabledExtensions.includes(projectReadExtensionName) && !project) {
    throw new Error('Set extensions.coding_root when enabling pipal.project-read.');
  }
  if (allowlist !== undefined) {
    console.warn('extensions.enabled is a strict allowlist: it replaces defaults and will not inherit new capabilities. Use extensions.add and extensions.disabled to customize defaults, or keep enabled to retain the exact allowlist.');
  }
  return {
    host, port, origin: origin.origin, localOrigin, authMode,
    routineChannel: parsed.telegram?.routine_channel?.toString(), dmUserId: parsed.telegram?.dm_user_id,
    dataDir: resolve(root, parsed.storage?.data_dir?.trim() ?? 'data'),
    agentInstructions: resolve(root, parsed.agent?.instructions?.trim() ?? 'agents/chat.md'),
    enabledExtensions,
    extensionModules,
    mcpServers,
    hostedSearchEnabled: enabledExtensions.includes(hostedSearchExtensionName),
    delegationEnabled: enabled.includes('pipal.delegate'),
    routinesEnabled: enabled.includes('pipal.routines'),
    codingRoot: project ? resolve(root, project) : undefined,
    developmentWorkspace: projectToolsEnabled && dev ? { ...dev, user: dev.user ?? 'pipal-dev',
      ssh_config: dev.ssh_config && resolve(root, dev.ssh_config) } : undefined,
    projectShell: projectToolsEnabled ? projectShell : undefined,
    workspaceRoot: workspaceEnabled && workspace ? resolve(root, workspace) : undefined,
    maxTurns: parsed.runtime?.max_turns,
    maxConcurrentRuns: parsed.runtime?.max_concurrent_runs,
    workerMaxTurns: parsed.runtime?.worker_max_turns,
    workerTimeoutMs: parsed.runtime?.worker_timeout_ms,
    runTimeoutMs: parsed.runtime?.run_timeout_ms,
    openaiModel: parsed.runtime?.openai_model?.trim(),
    deepseekModel: parsed.runtime?.deepseek_model?.trim()
  };
}
