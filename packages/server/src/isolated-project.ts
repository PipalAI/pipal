import type { Extension } from '@earendil-works/pi-durable';
import type { RuntimeOptions } from '@pipal/core';
import type { Profile } from '@pipal/core/contracts';
import { projectReadExtensionName, projectCodingName, projectShellName } from './extension-names.ts';
import type { ProjectShellConfig } from './project-shell.ts';
import type { DevelopmentConfig } from './development-workspace.ts';

const toolNames = [projectCodingName, projectShellName];

/**
 * Open the configured workspace before granting its tools. A failed probe disables those grants until restart.
 */
export async function loadIsolatedProject(
  { enabledExtensions, projectShell, developmentWorkspace }: { enabledExtensions: readonly string[]; projectShell?: ProjectShellConfig; developmentWorkspace?: DevelopmentConfig },
  profiles: Profile[]
): Promise<{ profiles: Profile[]; extensions: Extension[]; workspaceApproval?: RuntimeOptions['workspaceApproval'] }> {
  if (profiles.some(profile => profile.extensions.includes(projectCodingName) && profile.extensions.includes(projectReadExtensionName))) {
    throw new Error('A profile must choose either the isolated project reader or the host project reader.');
  }
  const names = enabledExtensions.filter(name => toolNames.includes(name));
  if (!(projectShell || developmentWorkspace) || !names.length) return { profiles, extensions: [] };
  try {
    const tools: Pick<NonNullable<RuntimeOptions['workspaceApproval']>, 'scope' | 'projects' | 'openProject'> & { shell: Extension; coding: Extension } = developmentWorkspace
      ? await (await import('./development-workspace.ts')).createDevelopmentTools(developmentWorkspace)
      : await (await import('./project-shell.ts')).createProjectTools(projectShell!);
    const { shell, coding, ...workspace } = tools;
    const extensions = [shell, coding].filter(extension => names.includes(extension.name));
    return { profiles, extensions, workspaceApproval: { ...workspace, extensions: extensions.map(extension => extension.name) } };
  } catch (error) {
    console.warn(`Disabled ${names.join(' and ')} until Pipal restarts: ${error instanceof Error ? error.message : String(error)}`);
    return {
      profiles: profiles.map(profile => ({ ...profile, extensions: profile.extensions.filter(name => !names.includes(name)) })),
      extensions: []
    };
  }
}
