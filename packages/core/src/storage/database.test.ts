import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SyneraDatabase } from './database.js';

test('SyneraDatabase configures WAL, FK, indexes, and all 5 tables', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-db-test-'));
  const dbPath = path.join(dir, 'synera.db');
  const db = new SyneraDatabase(dbPath);

  try {
    assert.equal(db.getJournalMode().toLowerCase(), 'wal');
    assert.equal(db.getForeignKeysEnabled(), true);
    assert.deepEqual(db.listIndexes(), ['idx_audit_created', 'idx_pending_jid_exp']);

    // Foreign key constraint prevents orphan session
    assert.throws(() => {
      db.upsertSession({ jid: '62899999999@s.whatsapp.net', activeCwd: '/tmp' });
    });

    // Users + LID resolution
    const admin = db.upsertUser({
      jid: '6281234567890@s.whatsapp.net',
      lid: '55443322@lid',
      name: 'Budi',
    });
    assert.equal(admin.role, 'admin');
    assert.equal(db.resolveAdminUser('55443322@lid')?.jid, admin.jid);
    assert.equal(db.resolveAdminUser('6281234567890@s.whatsapp.net')?.name, 'Budi');
    assert.equal(db.resolveAdminUser('6280000000000@s.whatsapp.net'), null);

    // Upsert preserves existing LID when omitted
    const updated = db.upsertUser({ jid: admin.jid, name: 'Budi Santoso' });
    assert.equal(updated.name, 'Budi Santoso');
    assert.equal(updated.lid, '55443322@lid');

    // Sessions
    const sess = db.getOrCreateSession(admin.jid, '/home/synera/workspaces/default');
    assert.equal(sess.activeModel, 'auto');

    // Pending actions + startup recovery clears only pty_prompt
    const now = Date.now();
    db.createPendingAction({
      id: 'p-pty',
      jid: admin.jid,
      kind: 'pty_prompt',
      skillName: 'agent',
      summary: 'Continue? [y/N]',
      commandSpec: { pid: 123 },
      expiresAt: now + 60_000,
    });
    db.createPendingAction({
      id: 'p-cmd',
      jid: admin.jid,
      kind: 'command',
      skillName: 'repo-ops',
      summary: 'git push origin main',
      commandSpec: { op: 'push' },
      expiresAt: now + 120_000,
    });
    db.createPendingAction({
      id: 'p-exp',
      jid: admin.jid,
      kind: 'command',
      skillName: 'repo-ops',
      summary: 'expired',
      commandSpec: {},
      expiresAt: now - 10,
    });

    const recovery = db.runStartupRecovery();
    assert.equal(recovery.clearedPtyPrompts, 1);
    assert.equal(db.getActivePendingAction(admin.jid, now)?.id, 'p-cmd');
    assert.equal(db.pruneExpiredPendingActions(now), 1);

    // wa_auth_state with BufferJSON & batch upsert/delete
    const keyBytes = Buffer.from([7, 8, 9, 200, 201]);
    db.setAuthState('creds', { me: { id: admin.jid }, noise: keyBytes });
    const creds = db.getAuthState<{ me: { id: string }; noise: Buffer }>('creds');
    assert.ok(creds);
    assert.ok(Buffer.isBuffer(creds.noise));
    assert.deepEqual(creds.noise, keyBytes);

    db.setAuthStateBatch([
      { key: 'session:a', value: { k: new Uint8Array([1, 2]) } },
      { key: 'session:b', value: { k: new Uint8Array([3, 4]) } },
    ]);
    assert.deepEqual(db.listAuthStateKeys('session:'), ['session:a', 'session:b']);
    db.setAuthStateBatch([{ key: 'session:a', value: null }]);
    assert.deepEqual(db.listAuthStateKeys('session:'), ['session:b']);
    assert.equal(db.deleteAuthStateByPrefix('session:'), 1);

    // Audit logs & pruning
    db.insertAuditLog({
      jid: admin.jid,
      skillName: 'runtime-runner',
      inputText: 'npm run build',
      status: 'success',
      durationMs: 420,
      createdAt: now - 10_000,
    });
    db.insertAuditLog({
      jid: admin.jid,
      inputText: 'perbaiki bug login',
      status: 'failed',
      durationMs: 900,
      createdAt: now,
    });
    const recent = db.listRecentAuditLogs(5);
    assert.equal(recent[0]?.inputText, 'perbaiki bug login');
    assert.equal(db.pruneAuditLogsOlderThan(now - 5_000), 1);

    const stats = db.getStats(now);
    assert.equal(stats.userCount, 1);
    assert.equal(stats.sessionCount, 1);
    assert.equal(stats.activePendingCount, 1);
    assert.equal(stats.auditLogCount, 1);
    assert.equal(stats.authStateKeyCount, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
