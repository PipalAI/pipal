import { defaultDevelopmentProject, developmentProjectName, workspaceLocationLabels, type ProfileInfo, type WorkspaceChoice } from '@pipal/core/contracts';

export const workspaceSettingsKey = 'pipal.workspace:' + import.meta.env.BASE_URL;
export const dockerShellHint = 'Shell commands run without network access.';

export function workspaceLabel(location: WorkspaceChoice) {
  return location === 'none' ? 'No workspace' : workspaceLocationLabels[location];
}

export function locationOptions(locations: ProfileInfo['locations'] = [], current?: WorkspaceChoice) {
  const hasAlternative = locations.length ? locations.some(item => !item.unavailable && item.id !== current) : current !== 'none';
  if (!current || !hasAlternative) return [];
  const options: { id: WorkspaceChoice; name: string; disabled?: boolean }[] = locations.map(({ id, unavailable }) => ({
    id, name: workspaceLabel(id) + (unavailable ? ' (unavailable)' : ''), disabled: unavailable
  }));
  if (!options.length || current === 'none') options.push({ id: 'none', name: workspaceLabel('none') });
  if (!options.some(option => option.id === current)) options.unshift({ id: current, name: workspaceLabel(current) + ' (disabled)', disabled: true });
  return options;
}

export function projectAccess(profile: ProfileInfo | undefined, location?: WorkspaceChoice) {
  if (profile?.locations) return profile.locations.find(item => item.id === location);
  return location ? undefined : profile;
}

function projectKey(location?: WorkspaceChoice) {
  return 'pipal.project:' + import.meta.env.BASE_URL + (location ? ':' + location : '');
}

export function rememberProject(value: string, location?: WorkspaceChoice) {
  try { localStorage.setItem(projectKey(location), value); } catch { /* Storage is optional. */ }
}

export function preferredProject(profile: ProfileInfo | undefined, location?: WorkspaceChoice) {
  const access = projectAccess(profile, location);
  if (!access?.projects) return;
  try {
    const saved = localStorage.getItem(projectKey(location));
    if (saved && location && access.canCreateProjects && developmentProjectName.test(saved)) return saved;
    // Before location selection, only SSH workspaces had named projects.
    const preferred = saved ?? (location === 'ssh' ? localStorage.getItem(projectKey()) : null);
    if (preferred && access.projects.includes(preferred)) return preferred;
  } catch { /* Storage is optional. */ }
  return access.canCreateProjects ? defaultDevelopmentProject : access.projects[0];
}
