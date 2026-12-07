import type { ProjectDto, SessionDto } from '../../generated/relay-contracts';

type SelectableProject = {
  owner?: { id: string; displayName?: string } | null;
  access_role?: 'owner' | 'viewer' | 'collaborator' | 'manager';
};

export function canSelectProjectForNewConversation(project: SelectableProject, userId?: string | null): boolean {
  if (!userId) return false;
  if (project.owner?.id === userId || project.access_role === 'owner') return true;
  return project.access_role === 'collaborator' || project.access_role === 'manager';
}

export function filterSelectableProjects<T extends SelectableProject>(
  projects: T[],
  userId?: string | null,
): T[] {
  return projects.filter((project) => canSelectProjectForNewConversation(project, userId));
}

export function getProjectOptionLabel(project: SelectableProject & { name: string }) {
  const owner = project.access_role && project.access_role !== 'owner' ? project.owner?.displayName : undefined;
  return owner ? `${project.name} · ${owner}` : project.name;
}

export function findOwnedProjectByDirectory<T extends SelectableProject & { path: string }>(
  projects: T[], directory: string, userId?: string | null,
): T | undefined {
  if (!userId) return;
  // Directory browsing and project creation both return the server's real path.
  const pathKey = (value: string) => /^(?:[a-z]:[/\\]|[\\/]{2})/i.test(value)
    ? value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    : value.replace(/\/+$/, '') || '/';
  const target = pathKey(directory);
  return projects.find(project => (project.owner?.id === userId || project.access_role === 'owner')
    && pathKey(project.path) === target);
}

export function resolveDefaultProjectId(projects: ProjectDto[], preferredProjectId?: string | null): string | null {
  if (preferredProjectId && projects.some((project) => project.id === preferredProjectId)) return preferredProjectId;
  return projects.find((project) => project.is_system === 1)?.id ?? null;
}

export function resolveSessionProjectId(session: SessionDto, projects: ProjectDto[]): string | null {
  if (session.project_id && projects.some((project) => project.id === session.project_id)) {
    return session.project_id;
  }
  return resolveDefaultProjectId(projects);
}

const SHOW_ALL_PROJECTS_STORAGE_KEY = 'relay.sidebar.showAllProjects.v1';

type SidebarPreferenceStorage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

function getBrowserStorage(): SidebarPreferenceStorage | null {
  return typeof localStorage === 'undefined' ? null : localStorage;
}

export function readShowAllProjectsPreference(storage = getBrowserStorage()): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(SHOW_ALL_PROJECTS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function storeShowAllProjectsPreference(showAll: boolean, storage = getBrowserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(SHOW_ALL_PROJECTS_STORAGE_KEY, showAll ? '1' : '0');
  } catch {
    // 浏览器禁用存储时仅当前页面生效。
  }
}
