import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MaintenanceScheduler, cleanStaleTempFiles, runMaintenanceOnce } from './maintenance.js';
import { SyneraDatabase } from './storage/database.js';
import { UnsafeDirectoryError } from './utils/fs-safe.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

test('runMaintenanceOnce prunes expired pending actions, old audit logs, and stale synera-* files only', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-maint-test-'));
  const tmpDir = path.join(base, 'tmp');
  const outsideFile = path.join(base, 'outside.txt');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(outsideFile, 'keep-me');

  const staleSynera = path.join(tmpDir, 'synera-old.txt');
  const freshSynera = path.join(tmpDir, 'synera-fresh.txt');
  const staleOther = path.join(tmpDir, 'other-old.txt');
  const symlinkSynera = path.join(tmpDir, 'synera-link.txt');
  const subdirSynera = path.join(tmpDir, 'synera-dir');

  fs.writeFileSync(staleSynera, 'stale');
  fs.writeFileSync(freshSynera, 'fresh');
  fs.writeFileSync(staleOther, 'other');
  fs.symlinkSync(outsideFile, symlinkSynera);
  fs.mkdirSync(subdirSynera);

  const now = Date.now();
  const oldSec = (now - 60_000) / 1000;
  const freshSec = (now - 1_000) / 1000;
  fs.utimesSync(staleSynera, oldSec, oldSec);
  fs.utimesSync(staleOther, oldSec, oldSec);
  fs.utimesSync(freshSynera, freshSec, freshSec);

  const db = new SyneraDatabase(path.join(base, 'synera.db'));
  try {
    const admin = db.upsertUser({
      jid: '6281234567890@s.whatsapp.net',
      name: 'Owner',
    });

    // Expired vs active pending actions
    db.createPendingAction({
      jid: admin.jid,
      kind: 'pty_prompt',
      skillName: 'agent',
      summary: 'expired',
      commandSpec: {},
      expiresAt: now - 5_000,
    });
    const active = db.createPendingAction({
      jid: admin.jid,
      kind: 'pty_prompt',
      skillName: 'agent',
      summary: 'active',
      commandSpec: {},
      expiresAt: now + 60_000,
    });

    // Fresh audit log (not pruned yet at `now`)
    db.insertAuditLog({
      jid: admin.jid,
      inputText: '/status',
      status: 'success',
      durationMs: 12,
    });

    const report1 = runMaintenanceOnce({
      db,
      tmpDir,
      tmpMaxAgeMs: 10_000,
      auditRetentionDays: 30,
      now,
    });

    assert.equal(report1.prunedPending, 1);
    assert.equal(report1.prunedAuditLogs, 0);
    assert.equal(report1.removedTempFiles, 1);
    assert.equal(db.getActivePendingAction(admin.jid, now)?.id, active.id);
    assert.equal(db.listRecentAuditLogs(10).length, 1);

    // Only stale synera-* regular file is deleted
    assert.equal(fs.existsSync(staleSynera), false);
    assert.equal(fs.existsSync(freshSynera), true);
    assert.equal(fs.existsSync(staleOther), true);
    assert.equal(fs.lstatSync(symlinkSynera).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'keep-me');
    assert.equal(fs.lstatSync(subdirSynera).isDirectory(), true);

    // Advance 31 days: audit log and previously active pending action get pruned
    const futureNow = now + 31 * MS_PER_DAY;
    const report2 = runMaintenanceOnce({
      db,
      tmpDir,
      tmpMaxAgeMs: 10_000,
      auditRetentionDays: 30,
      now: futureNow,
    });
    assert.equal(report2.prunedPending, 1);
    assert.equal(report2.prunedAuditLogs, 1);
    assert.equal(report2.removedTempFiles, 1); // freshSynera is now stale too
    assert.equal(db.listRecentAuditLogs(10).length, 0);
  } finally {
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('cleanStaleTempFiles skips missing tmpDir and rejects symlink or dangling symlink tmpDir', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-maint-sec-'));
  const realDir = path.join(base, 'real');
  const symDir = path.join(base, 'sym');
  const danglingDir = path.join(base, 'dangling');
  fs.mkdirSync(realDir);
  fs.symlinkSync(realDir, symDir);
  fs.symlinkSync(path.join(base, 'missing-target'), danglingDir);

  try {
    assert.equal(cleanStaleTempFiles(path.join(base, 'does-not-exist'), 1000), 0);
    assert.throws(() => cleanStaleTempFiles(symDir, 1000), UnsafeDirectoryError);
    assert.throws(() => cleanStaleTempFiles(danglingDir, 1000), UnsafeDirectoryError);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('MaintenanceScheduler runs immediately on start, is idempotent, and stops cleanly', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-maint-sched-'));
  const db = new SyneraDatabase(path.join(base, 'synera.db'));
  const reports: number[] = [];
  const errors: unknown[] = [];

  try {
    const scheduler = new MaintenanceScheduler({
      db,
      tmpDir: path.join(base, 'tmp'),
      intervalMs: 60_000,
      tmpMaxAgeMs: 10_000,
      auditRetentionDays: 30,
      onReport: (r) => reports.push(r.removedTempFiles),
      onError: (e) => errors.push(e),
    });

    const first = scheduler.start();
    const second = scheduler.start();
    scheduler.stop();
    scheduler.stop();

    assert.ok(first);
    assert.equal(second, null);
    assert.equal(reports.length, 1);
    assert.equal(errors.length, 0);
  } finally {
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
