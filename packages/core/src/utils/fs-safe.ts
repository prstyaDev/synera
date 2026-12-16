import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class UnsafeDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeDirectoryError';
  }
}

function isSharedSystemDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  return resolved === root || resolved === path.resolve(os.tmpdir());
}

/**
 * Ensures `dirPath` exists as a real (non-symlink) directory owned by the
 * current user with mode `0o700`. Protects against pre-created symlink hijacks
 * and world-readable directories inside shared paths like `/tmp`.
 */
export function ensurePrivateDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  if (isSharedSystemDir(resolved)) {
    throw new UnsafeDirectoryError(
      `Direktori privat tidak boleh langsung memakai direktori sistem: ${resolved}`,
    );
  }

  if (fs.existsSync(resolved)) {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new UnsafeDirectoryError(`Direktori privat menolak symlink: ${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw new UnsafeDirectoryError(`Path bukan direktori: ${resolved}`);
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new UnsafeDirectoryError(`Direktori privat dimiliki user lain: ${resolved}`);
    }
    if ((stat.mode & 0o077) !== 0) {
      fs.chmodSync(resolved, 0o700);
    }
    return resolved;
  }

  // Also check if a broken symlink sits at `resolved` (existsSync returns false for dangling symlinks)
  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      throw new UnsafeDirectoryError(`Direktori privat menolak symlink: ${resolved}`);
    }
  } catch (err) {
    if (err instanceof UnsafeDirectoryError) {
      throw err;
    }
    // ENOENT expected when path genuinely does not exist
  }

  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new UnsafeDirectoryError(`Direktori privat tidak valid: ${resolved}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new UnsafeDirectoryError(`Direktori privat dimiliki user lain: ${resolved}`);
  }
  fs.chmodSync(resolved, 0o700);
  return resolved;
}

export function chmodFileIfExists(filePath: string, mode: number): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      fs.chmodSync(filePath, mode);
    }
  } catch {
    // Ignore when file does not exist or filesystem lacks POSIX modes
  }
}
