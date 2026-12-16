import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@synera/core';
import { formatInitReport, runInit } from './init.js';
import { runStatusReport } from './status.js';

test('runInit seeds admin, creates default workspace, checks deps, and is idempotent', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-init-test-'));
  const config = resolveConfig(
    {
      SYNERA_DB_PATH: path.join(base, 'data', 'synera.db'),
      SYNERA_WORKSPACES_DIR: path.join(base, 'workspaces'),
      SYNERA_TMP_DIR: path.join(base, 'tmp'),
      SYNERA_AGENT_BIN: 'node',
    },
    base,
  );

  try {
    const first = await runInit({
      config,
      phone: '0812-3456-7890',
      name: 'Pras',
      lid: '112233@lid',
      interactive: false,
    });

    assert.equal(first.user.jid, '6281234567890@s.whatsapp.net');
    assert.equal(first.user.lid, '112233@lid');
    assert.equal(first.user.role, 'admin');
    assert.ok(fs.existsSync(first.defaultWorkspacePath));
    assert.ok(fs.existsSync(first.dbPath));
    assert.ok(first.dependencies.some((d) => d.command === 'node' && d.found));
    assert.ok(first.dependencies.some((d) => d.command === 'git' && d.found));

    const report = formatInitReport(first);
    assert.ok(report.includes('Pras'));
    assert.ok(report.includes('WAL aktif'));

    // Repeat init updates name cleanly without duplicating user
    const second = await runInit({
      config,
      phone: '+6281234567890',
      name: 'Prasetyo',
      interactive: false,
    });
    assert.equal(second.user.jid, first.user.jid);
    assert.equal(second.user.name, 'Prasetyo');
    assert.equal(second.user.lid, '112233@lid');

    const status = runStatusReport(config);
    assert.ok(status.includes('Prasetyo'));
    assert.ok(status.includes('WAL'));
    assert.ok(status.includes('Admin      : 1'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runInit rejects missing phone in non-interactive mode', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-init-err-'));
  const prevPhone = process.env.SYNERA_ADMIN_PHONE;
  delete process.env.SYNERA_ADMIN_PHONE;
  const config = resolveConfig(
    {
      SYNERA_DB_PATH: path.join(base, 'synera.db'),
      SYNERA_WORKSPACES_DIR: path.join(base, 'workspaces'),
      SYNERA_TMP_DIR: path.join(base, 'tmp'),
    },
    base,
  );

  try {
    await assert.rejects(() => runInit({ config, interactive: false }), /Nomor WhatsApp admin wajib/);
  } finally {
    if (prevPhone !== undefined) {
      process.env.SYNERA_ADMIN_PHONE = prevPhone;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runInit strips ANSI escape sequences and bounds admin name length', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-init-ansi-'));
  const config = resolveConfig(
    {
      SYNERA_DB_PATH: path.join(base, 'synera.db'),
      SYNERA_WORKSPACES_DIR: path.join(base, 'workspaces'),
      SYNERA_TMP_DIR: path.join(base, 'tmp'),
    },
    base,
  );

  try {
    const res = await runInit({
      config,
      phone: '081234567890',
      name: `\u001b[31mPras\u001b[0m\0 ${'x'.repeat(100)}`,
      interactive: false,
    });
    assert.ok(!res.user.name.includes('\u001b'));
    assert.ok(!res.user.name.includes('\0'));
    assert.ok(res.user.name.length <= 64);
    assert.ok(res.user.name.startsWith('Pras '));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
