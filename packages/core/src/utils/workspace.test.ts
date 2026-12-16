import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  WorkspacePathError,
  formatWorkspaceLabel,
  listWorkspaces,
  resolveWorkspacePath,
} from './workspace.js';

test('resolveWorkspacePath confines folders inside root and rejects traversal & symlinks', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-ws-test-'));
  const root = path.join(base, 'workspaces');
  const sibling = path.join(base, 'workspaces-evil');
  const outside = path.join(base, 'outside-secret');

  fs.mkdirSync(path.join(root, 'wibufy-api', 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'default'), { recursive: true });
  fs.mkdirSync(path.join(root, '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes.txt'), 'hi');
  fs.mkdirSync(sibling, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'escape-link'));
  fs.symlinkSync(path.join(root, 'wibufy-api'), path.join(root, 'safe-alias'));

  try {
    const resolved = resolveWorkspacePath(root, 'wibufy-api');
    assert.equal(resolved, fs.realpathSync(path.join(root, 'wibufy-api')));
    assert.equal(formatWorkspaceLabel(root, resolved), 'wibufy-api');

    // Nested valid folder
    const nested = resolveWorkspacePath(root, 'wibufy-api/src');
    assert.equal(formatWorkspaceLabel(root, nested), path.join('wibufy-api', 'src'));

    // Internal symlink staying within root is allowed
    const alias = resolveWorkspacePath(root, 'safe-alias');
    assert.equal(alias, fs.realpathSync(path.join(root, 'wibufy-api')));

    // Traversal attacks rejected
    for (const bad of ['..', '../outside-secret', '../workspaces-evil', 'wibufy-api/../../etc', '/etc/passwd']) {
      assert.throws(
        () => resolveWorkspacePath(root, bad, { mustExist: false }),
        (err: unknown) => err instanceof WorkspacePathError && err.code === 'PATH_TRAVERSAL',
      );
    }

    // Symlink escape rejected (both existing and non-existent child beneath symlink)
    assert.throws(
      () => resolveWorkspacePath(root, 'escape-link'),
      (err: unknown) => err instanceof WorkspacePathError && err.code === 'SYMLINK_ESCAPE',
    );
    assert.throws(
      () => resolveWorkspacePath(root, 'escape-link/new-child', { mustExist: false }),
      (err: unknown) => err instanceof WorkspacePathError && err.code === 'SYMLINK_ESCAPE',
    );

    // Invalid inputs
    assert.throws(
      () => resolveWorkspacePath(root, '   '),
      (err: unknown) => err instanceof WorkspacePathError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => resolveWorkspacePath(root, 'app\0evil'),
      (err: unknown) => err instanceof WorkspacePathError && err.code === 'INVALID_INPUT',
    );

    // File instead of directory & missing directory
    assert.throws(
      () => resolveWorkspacePath(root, 'notes.txt'),
      (err: unknown) => err instanceof WorkspacePathError && err.code === 'NOT_DIRECTORY',
    );
    assert.throws(
      () => resolveWorkspacePath(root, 'does-not-exist'),
      (err: unknown) => err instanceof WorkspacePathError && err.code === 'NOT_FOUND',
    );

    // Non-existent allowed when mustExist: false
    const future = resolveWorkspacePath(root, 'brand-new', { mustExist: false });
    assert.equal(future, path.join(path.resolve(root), 'brand-new'));

    // listWorkspaces omits dotfiles, plain files, and escaping symlinks
    assert.deepEqual(listWorkspaces(root), ['default', 'safe-alias', 'wibufy-api']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
