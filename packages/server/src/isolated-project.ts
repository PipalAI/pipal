import type { Extension } from '@earendil-works/pi-durable';
import type { RuntimeOptions } from '@pipal/core';
import type { Profile } from '@pipal/core/contracts';
import { projectReadExtensionName, projectCodingName, projectShellName } from './extension-names.ts';
import type { ProjectShellConfig } from './project-shell.ts';

const toolNames = [projectCodingName, projectShellName];

/**
 * Builds the enabled Docker project tools and the approval gate that covers them. When Docker, the volume
 * or the image is unavailable, Pipal starts without them and the profiles lose those grants until a restart.
 */
export async function loadIsolatedProject(
  { enabledExtensions, projectShell }: { enabledExtensions: readonly string[]; projectShell?: ProjectShellConfig },
  profiles: Profile[]
): Promise<{ profiles: Profile[]; extensions: Extension[]; workspaceApproval?: RuntimeOptions['workspaceApproval'] }> {
  if (profiles.some(profile => profile.extensions.includes(projectCodingName) && profile.extensions.includes(projectReadExtensionName))) {
    throw new Error('A profile must choose either the isolated project reader or the host project reader.');
  }
  const names = enabledExtensions.filter(name => toolNames.includes(name));
  if (!projectShell || !names.length) return { profiles, extensions: [] };
  try {
    const { createProjectTools } = await import('./project-shell.ts');
    const { shell, coding, scope } = await createProjectTools(projectShell);
    const extensions = [shell, coding].filter(extension => names.includes(extension.name));
    return { profiles, extensions, workspaceApproval: { scope, extensions: extensions.map(extension => extension.name) } };
  } catch (error) {
    console.warn(`Disabled ${names.join(' and ')} until Pipal restarts: ${error instanceof Error ? error.message : String(error)}`);
    return {
      profiles: profiles.map(profile => ({ ...profile, extensions: profile.extensions.filter(name => !names.includes(name)) })),
      extensions: []
    };
  }
}
