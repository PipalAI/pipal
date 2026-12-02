import { randomUUID } from 'node:crypto';
import { readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, posix } from 'node:path';
import { withAbortSignal } from '@earendil-works/chord/context';
import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';
import { developmentProject, executionLocation, RuntimeError, type WorkspaceBinding, type WorkspaceLocations } from '@pipal/core';
import { sameWorkspaceSelection, workspaceLocations, type Profile, type WorkspaceLocation, type WorkspacePreferences, type WorkspaceSettings } from '@pipal/core/contracts';
import { createDevelopmentTools, createLocalTools, localWorkspaceAccount, type DevelopmentConfig } from './development-workspace.ts';
import { projectCodingName, projectReadExtensionName, projectShellName } from './extension-names.ts';
import { projectFileTools } from './project-coding.ts';
import { createProjectTools, type ProjectShellConfig } from './project-shell.ts';
import { bashDefinition, cloneDefinition } from './project-tool-definitions.ts';

type Config = { dataDir: string; enabledExtensions: readonly string[]; developmentWorkspace?: DevelopmentConfig; projectShell?: ProjectShellConfig };
type OpenLocation = { binding: WorkspaceBinding; tools: Map<string, ToolRegistration>; lifetime: AbortController };
type Stored = WorkspacePreferences & { legacy?: 'docker'; legacyDockerScope?: string };

function valid(input: WorkspacePreferences) {
  return input && Number.isSafeInteger(input.revision) && input.revision >= 0 && Array.isArray(input.enabled)
    && input.enabled.every(id => workspaceLocations.includes(id)) && new Set(input.enabled).size === input.enabled.length
    && (input.defaultLocation === null ? input.enabled.length === 0 : input.enabled.includes(input.defaultLocation))
    && (input.defaultYolo === undefined || typeof input.defaultYolo === 'boolean');
}

export async function loadWorkspaceLocations(config: Config, profiles: Profile[]) {
  if (profiles.some(profile => profile.extensions.includes(projectCodingName) && profile.extensions.includes(projectReadExtensionName))) {
    throw new Error('A profile must choose either the isolated project reader or the host project reader.');
  }
  const names = [projectShellName, projectCodingName].filter(name => config.enabledExtensions.includes(name));
  const data = await realpath(config.dataDir);
  const path = join(data, 'workspace-settings.json');
  const directory = join(data, 'projects');
  const local = { ...localWorkspaceAccount(), host: hostname(), directory };
  const ssh = config.developmentWorkspace;
  const docker = config.projectShell;
  let prefs: Stored;
  let firstStart = false;
  async function persist(next: Stored) {
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      await rename(tmp, path);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }
  try {
    prefs = JSON.parse(await readFile(path, 'utf8'));
    if (!valid(prefs) || (prefs.legacy !== undefined && prefs.legacy !== 'docker') ||
      (prefs.legacyDockerScope !== undefined && !/^[a-f0-9]{64}$/.test(prefs.legacyDockerScope))) throw new Error('Invalid saved workspace preferences.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // The runtime holds the store lock and has not opened SQLite yet. A configured destination
    // on a fresh install is available for selection; only an upgrade imports its previous grant.
    const upgrading = await stat(join(data, 'durable.sqlite')).then(info => info.isFile(), error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    const configured = ssh ? 'ssh' : docker ? 'docker' : null;
    const initial = upgrading && names.length ? configured : null;
    prefs = { enabled: initial ? [initial] : [], defaultLocation: initial, revision: 0, ...(initial === 'docker' && { legacy: 'docker' }) };
    firstStart = true;
  }

  const open = new Map<WorkspaceLocation, OpenLocation>();
  const failures = new Map<WorkspaceLocation, string>();
  const listeners = new Set<() => void>();
  function notify() { for (const listener of listeners) listener(); }

  function info(id: WorkspaceLocation): WorkspaceSettings['locations'][number] {
    const detail: WorkspaceSettings['locations'][number] = { id };
    if (id === 'local') {
      Object.assign(detail, local);
    } else if (id === 'ssh') {
      if (ssh) Object.assign(detail, { account: ssh.user, host: ssh.host,
        directory: ssh.projects_root ?? posix.join(Object.values(ssh.projects!)[0], '.pipal-projects') });
      else detail.setup = 'In config.toml, set host, user, projects_root and ssh_config under [extensions.development_workspace]. Use a separate account that can write to the projects folder. Configure its SSH key and pin the verified host key in known_hosts. Restart Pipal, then enable SSH machine.';
    } else if (docker) detail.directory = '/workspace';
    else detail.setup = 'Configure extensions.project_shell with a Docker project image and volume, then restart Pipal.';
    if (!names.length) detail.setup = 'Add pipal.coding or pipal.bash to extensions.enabled in config.toml and restart Pipal.';
    if (failures.has(id)) detail.error = failures.get(id);
    return detail;
  }

  async function probe(id: WorkspaceLocation): Promise<OpenLocation> {
    const setup = info(id).setup;
    if (setup) throw new RuntimeError(400, setup);
    const lifetime = new AbortController();
    const lifecycle = {
      signal: lifetime.signal,
      unavailable(error: Error) {
        if (open.get(id)?.lifetime !== lifetime) return;
        open.delete(id);
        failures.set(id, error.message);
        lifetime.abort(error);
        notify();
      },
      projectsChanged() { if (open.get(id)?.lifetime === lifetime) notify(); }
    };
    try {
      const backend = id === 'local' ? await createLocalTools(directory, lifecycle)
        : id === 'ssh' ? await createDevelopmentTools(ssh!, lifecycle) : await createProjectTools(docker!);
      const { coding, shell, ...binding } = backend;
      const tools = new Map<string, ToolRegistration>();
      for (const ext of [shell, coding]) {
        if (names.includes(ext.name)) for (const tool of ext.tools ?? []) tools.set(tool.name, tool);
      }
      return { binding: { ...binding, toolNames: [...tools.keys()] }, tools, lifetime };
    } catch (error) {
      lifetime.abort();
      const message = error instanceof Error ? error.message : String(error);
      failures.set(id, message);
      throw new RuntimeError(503, message);
    }
  }

  // Load identities before the harness may resume an interrupted call. An unreachable machine stays selected.
  await Promise.all(prefs.enabled.map(async id => {
    try { open.set(id, await probe(id)); }
    catch (error) { console.warn(`Workspace ${id} unavailable: ${(error as Error).message}`); }
  }));
  // Older approval-mode chats did not record the volume's identity. Remember the migration
  // target once so those chats cannot follow a subsequent volume or image replacement.
  const dockerScope = open.get('docker')?.binding.scope;
  if (prefs.legacy && !prefs.legacyDockerScope && dockerScope) {
    prefs.legacyDockerScope = dockerScope;
    await persist(prefs);
  } else if (firstStart) await persist(prefs);

  function settings(): WorkspaceSettings {
    const ids = workspaceLocations.filter(id => id !== 'docker' || docker || prefs.legacy || prefs.enabled.includes(id));
    return { revision: prefs.revision, defaultLocation: prefs.defaultLocation, enabled: [...prefs.enabled],
      defaultYolo: prefs.defaultYolo ?? false, locations: ids.map(info) };
  }
  let writes = Promise.resolve();
  function save(input: WorkspacePreferences) {
    const write = writes.then(async () => {
      if (!valid(input)) throw new RuntimeError(400, 'Select enabled workspace locations and their default.');
      if (input.revision !== prefs.revision) throw new RuntimeError(409, 'Workspace settings changed. Reload the settings and try again.');
      const pending = new Map<WorkspaceLocation, OpenLocation>();
      try {
        const defaultYolo = input.defaultYolo ?? prefs.defaultYolo ?? false;
        const retry = sameWorkspaceSelection(prefs, input) && defaultYolo === (prefs.defaultYolo ?? false);
        for (const id of input.enabled) {
          if (open.has(id)) continue;
          const becameDefault = id === input.defaultLocation && id !== prefs.defaultLocation;
          if (retry || becameDefault || !prefs.enabled.includes(id)) pending.set(id, await probe(id));
        }
        const next = { ...prefs, revision: prefs.revision + 1, defaultLocation: input.defaultLocation, defaultYolo, enabled: [...input.enabled] };
        if (next.legacy && !next.legacyDockerScope) next.legacyDockerScope = pending.get('docker')?.binding.scope;
        await persist(next);
        prefs = next;
      } catch (error) {
        for (const location of pending.values()) location.lifetime.abort();
        throw error;
      }
      for (const [id, location] of open) {
        if (prefs.enabled.includes(id)) continue;
        open.delete(id);
        location.lifetime.abort(new Error('The workspace location was disabled.'));
      }
      for (const [id, location] of pending) { failures.delete(id); open.set(id, location); }
      return settings();
    });
    writes = write.then(() => {}, () => {});
    return write;
  }
  const locations: WorkspaceLocations = {
    settings, save, binding: id => open.get(id)?.binding, legacy: prefs.legacy,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get legacyDockerScope() { return prefs.legacyDockerScope; }
  };

  function route(definition: Omit<ToolRegistration, 'execute'>): ToolRegistration {
    return { ...definition, async execute(args, api, ctx) {
      const id = ctx.value(executionLocation);
      const location = id && open.get(id);
      if (!location) throw new Error('The selected workspace is unavailable.');
      const { scope, projects } = location.binding;
      const selected = ctx.value(developmentProject);
      if (projects ? !projects.some(project => project.scope === selected) : scope !== selected) throw new Error('The selected project has changed.');
      const tool = location.tools.get(definition.name);
      if (!tool) throw new Error('This tool is unavailable in the selected workspace.');
      return tool.execute(args, api, withAbortSignal(location.lifetime.signal, ctx));
    } };
  }
  const extensions: Extension[] = [
    { name: projectShellName, tools: [route(bashDefinition), ...(docker?.allow_git_clone ? [route(cloneDefinition)] : [])] },
    { name: projectCodingName, tools: projectFileTools.map(route) }
  ].filter(ext => names.includes(ext.name));
  return { profiles, extensions, workspaceApproval: { scope: 'workspace-locations', extensions: names, locations } };
}
