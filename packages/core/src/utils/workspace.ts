import fs from 'node:fs';
import path from 'node:path';

export type WorkspacePathErrorCode =
  | 'INVALID_INPUT'
  | 'PATH_TRAVERSAL'
  | 'SYMLINK_ESCAPE'
  | 'NOT_FOUND'
  | 'NOT_DIRECTORY';

export class WorkspacePathError extends Error {
  readonly code: WorkspacePathErrorCode;

  constructor(code: WorkspacePathErrorCode, message: string) {
    super(message);
    this.name = 'WorkspacePathError';
    this.code = code;
  }
}

export interface ResolveWorkspaceOptions {
  mustExist?: boolean;
  allowRoot?: boolean;
}

function isWithinRoot(candidate: string, root: string, allowEqual: boolean): boolean {
  if (candidate === root) {
    return allowEqual;
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

function findNearestExisting(target: string): string {
  let current = target;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return current;
}

/**
 * Resolves a project folder relative to `workspacesRoot` and guarantees it stays
 * strictly inside `workspacesRoot`, defending against `../` traversal and symlink escapes.
 */
export function resolveWorkspacePath(
  workspacesRoot: string,
  target: string,
  options: ResolveWorkspaceOptions = {},
): string {
  const { mustExist = true, allowRoot = false } = options;

  if (typeof target !== 'string') {
    throw new WorkspacePathError('INVALID_INPUT', 'Nama folder proyek harus berupa teks.');
  }

  const trimmed = target.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new WorkspacePathError('INVALID_INPUT', 'Nama folder proyek tidak valid.');
  }

  const root = path.resolve(workspacesRoot);
  if (path.isAbsolute(trimmed)) {
    throw new WorkspacePathError('PATH_TRAVERSAL', 'Path absolut tidak diperbolehkan; pakai nama folder di dalam workspace.');
  }

  const resolved = path.resolve(root, trimmed);
  if (!isWithinRoot(resolved, root, allowRoot)) {
    throw new WorkspacePathError('PATH_TRAVERSAL', 'Folder harus tetap berada di dalam direktori workspaces.');
  }

  const rootExists = fs.existsSync(root);
  const realRoot = rootExists ? fs.realpathSync(root) : root;

  const targetExists = fs.existsSync(resolved);
  if (mustExist && !targetExists) {
    throw new WorkspacePathError('NOT_FOUND', `Folder "${trimmed}" belum ketemu di workspaces.`);
  }

  if (targetExists) {
    const realTarget = fs.realpathSync(resolved);
    if (!isWithinRoot(realTarget, realRoot, allowRoot)) {
      throw new WorkspacePathError('SYMLINK_ESCAPE', 'Symlink keluar dari direktori workspaces ditolak.');
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isDirectory()) {
      throw new WorkspacePathError('NOT_DIRECTORY', `"${trimmed}" bukan folder.`);
    }
    return realTarget;
  }

  if (rootExists) {
    const ancestor = findNearestExisting(resolved);
    const realAncestor = fs.realpathSync(ancestor);
    if (!isWithinRoot(realAncestor, realRoot, true)) {
      throw new WorkspacePathError('SYMLINK_ESCAPE', 'Symlink keluar dari direktori workspaces ditolak.');
    }
  }

  return resolved;
}

/**
 * Re-validates an already-stored absolute `cwd` right before spawning a process,
 * catching workspaces replaced by symlinks, deleted folders, or changed root config.
 */
export function assertPathWithinWorkspaces(workspacesRoot: string, candidatePath: string): string {
  const root = path.resolve(workspacesRoot);
  if (!fs.existsSync(root)) {
    throw new WorkspacePathError('NOT_FOUND', 'Direktori workspaces belum tersedia.');
  }
  const realRoot = fs.realpathSync(root);

  if (!candidatePath || candidatePath.includes('\0') || !fs.existsSync(candidatePath)) {
    throw new WorkspacePathError('NOT_FOUND', 'Folder proyek aktif sudah nggak ada. Pilih lagi lewat `/use` ya.');
  }

  const realCandidate = fs.realpathSync(candidatePath);
  if (!isWithinRoot(realCandidate, realRoot, false)) {
    throw new WorkspacePathError(
      'SYMLINK_ESCAPE',
      'Folder proyek aktif terdeteksi di luar workspaces. Pilih ulang lewat `/use` ya.',
    );
  }

  if (!fs.statSync(realCandidate).isDirectory()) {
    throw new WorkspacePathError('NOT_DIRECTORY', 'Path proyek aktif bukan folder.');
  }

  return realCandidate;
}

export function listWorkspaces(workspacesRoot: string): string[] {
  const root = path.resolve(workspacesRoot);
  if (!fs.existsSync(root)) {
    return [];
  }

  const realRoot = fs.realpathSync(root);
  const entries = fs.readdirSync(realRoot, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const full = path.join(realRoot, entry.name);
    try {
      const realFull = fs.realpathSync(full);
      if (!isWithinRoot(realFull, realRoot, false)) {
        continue;
      }
      if (fs.statSync(realFull).isDirectory()) {
        results.push(entry.name);
      }
    } catch {
      // Skip broken symlinks or unreadable entries
    }
  }

  return results.sort((a, b) => a.localeCompare(b));
}

export function formatWorkspaceLabel(workspacesRoot: string, cwd: string): string {
  const root = path.resolve(workspacesRoot);
  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
  const rel = path.relative(realRoot, cwd);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return path.basename(cwd);
  }
  return rel;
}
