import { resolveCodexFileReferencePathResult } from './codex-file-directives.ts';

export const ABSOLUTE_FILE_PATH_PATTERN = /((?:[A-Za-z]:[\\/](?:[^<>:"|?*\s]+[\\/])*(?:[^<>:"|?*\s]+\.[A-Za-z0-9]{1,10}|\.[A-Za-z0-9][A-Za-z0-9._-]{0,63})|\/(?:[^/\s<>]+\/)+(?:[^/\s<>]+\.[A-Za-z0-9]{1,10}|\.[A-Za-z0-9][A-Za-z0-9._-]{0,63}))(?::\d+)?)/g;

export function parseMessageFileTarget(href: string | undefined): { path: string; line?: number } {
  let path = (href ?? '').trim().split('#', 1)[0];
  try { path = decodeURIComponent(path); } catch { /* Keep literal percent signs in filenames. */ }
  path = path.replace(/^\/+([A-Za-z]:)/, '$1').replace(/^([A-Za-z]):\/\/+/u, '$1:/');
  const suffix = /:(\d+)$/.exec(path);
  if (!suffix) return { path };
  const line = Number(suffix[1]);
  return { path: path.slice(0, suffix.index), line: Number.isSafeInteger(line) && line > 0 ? line : undefined };
}

export function normalizeMessageFilePath(href: string | undefined): string {
  return parseMessageFileTarget(href).path;
}

/** Relay emits ./ links even for extensionless artifacts. */
export function isMessageFileLink(href: string, normalized: string): boolean {
  if (!normalized || href.startsWith('javascript:') || href.startsWith('#')) return false;
  if (/^[A-Za-z]:[\\/]/.test(normalized) || normalized.startsWith('/') || normalized.startsWith('~/')) return true;
  if (normalized.startsWith('./')) {
    return normalized.slice(2).split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..');
  }
  return /\.\w{1,10}$/i.test(normalized) || (/[\\/]/.test(normalized) && /\.\w+$/i.test(normalized));
}

export function previewPathKey(path: string) {
  const normalized = path.replace(/\\/g, '/');
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

interface PreviewProjectContext {
  activeSessionId: string | null;
  currentProjectId: string | null;
  sessions: readonly { id: string; project_id: string | null }[];
  projects: readonly { id: string; path: string }[];
}

export function resolveFilePreviewPath(filePath: string, context: PreviewProjectContext, projectPath?: string) {
  const projectId = context.activeSessionId
    ? context.sessions.find((session) => session.id === context.activeSessionId)?.project_id
    : context.currentProjectId;
  const root = projectPath ?? context.projects.find((project) => project.id === projectId)?.path;
  return resolveCodexFileReferencePathResult(filePath, root);
}
