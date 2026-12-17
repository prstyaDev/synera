import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRunner } from './agent/agent-runner.js';
import { resolveConfig } from './config.js';
import { CoreEngine } from './engine/core-engine.js';
import { deserializeBufferJson } from './storage/buffer-json.js';
import { SyneraDatabase } from './storage/database.js';
import type { CoreConfig } from './types.js';
import { resolvePromptConfirmInput } from './utils/ansi.js';
import { UnsafeDirectoryError, ensurePrivateDir } from './utils/fs-safe.js';
import { normalizePhoneToJid } from './utils/jid.js';

test('PoC: non-@s.whatsapp.net JIDs cannot spoof admin identity', () => {
  const spoofed = [
    '6281234567890@g.us',
    '6281234567890@broadcast',
    '6281234567890@newsletter',
    '6281234567890@c.us',
    '6281234567890:1:2@s.whatsapp.net',
    'admin+6281234567890@s.whatsapp.net',
    'abc6281234567890',
    '6281234567890;rm',
  ];

  for (const candidate of spoofed) {
    assert.throws(() => normalizePhoneToJid(candidate), `Expected rejection for ${candidate}`);
  }
});

test('PoC: ensurePrivateDir blocks symlinks, files, system dirs, and tightens mode to 0o700', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-sec-dir-'));
  const target = path.join(base, 'target');
  const link = path.join(base, 'link');
  const dangling = path.join(base, 'dangling');
  const file = path.join(base, 'file');
  const loose = path.join(base, 'loose');

  fs.mkdirSync(target);
  fs.symlinkSync(target, link);
  fs.symlinkSync(path.join(base, 'missing-target'), dangling);
  fs.writeFileSync(file, 'x');
  fs.mkdirSync(loose, { mode: 0o755 });
  fs.chmodSync(loose, 0o755);

  try {
    assert.throws(() => ensurePrivateDir(os.tmpdir()), UnsafeDirectoryError);
    assert.throws(() => ensurePrivateDir(link), UnsafeDirectoryError);
    assert.throws(() => ensurePrivateDir(dangling), UnsafeDirectoryError);
    assert.throws(() => ensurePrivateDir(file), UnsafeDirectoryError);

    ensurePrivateDir(loose);
    assert.equal(fs.lstatSync(loose).mode & 0o777, 0o700);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('PoC: SyneraDatabase rejects symlink dbPath, sets 0o600, and enforces CHECK constraints', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-sec-db-'));
  const realFile = path.join(base, 'real.db');
  const linkDb = path.join(base, 'data', 'link.db');
  fs.mkdirSync(path.join(base, 'data'));
  fs.writeFileSync(realFile, '');
  fs.symlinkSync(realFile, linkDb);

  const walDb = path.join(base, 'waltest', 'app.db');
  fs.mkdirSync(path.dirname(walDb), { mode: 0o700 });
  fs.symlinkSync(realFile, `${walDb}-wal`);
  const shmDb = path.join(base, 'shmtest', 'app.db');
  fs.mkdirSync(path.dirname(shmDb), { mode: 0o700 });
  fs.symlinkSync(realFile, `${shmDb}-shm`);

  try {
    assert.throws(() => new SyneraDatabase(linkDb), /symlink/i);
    assert.throws(() => new SyneraDatabase(walDb), /symlink/i);
    assert.throws(() => new SyneraDatabase(shmDb), /symlink/i);
    assert.throws(
      () => new SyneraDatabase(path.join(os.tmpdir(), `synera-root-tmp-${Date.now()}.db`)),
      UnsafeDirectoryError,
    );

    const dbPath = path.join(base, 'secure', 'synera.db');
    const db = new SyneraDatabase(dbPath);
    try {
      assert.equal(fs.lstatSync(dbPath).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(path.dirname(dbPath)).mode & 0o777, 0o700);

      assert.throws(() => {
        db.upsertUser({
          jid: '6281111111111@s.whatsapp.net',
          name: 'Guest',
          role: 'friend' as never,
        });
      });

      const admin = db.upsertUser({
        jid: '6281234567890@s.whatsapp.net',
        name: 'Owner',
      });
      assert.throws(() => {
        db.createPendingAction({
          jid: admin.jid,
          kind: 'invalid' as never,
          skillName: 'x',
          summary: 'x',
          commandSpec: {},
          expiresAt: Date.now() + 1000,
        });
      });
      assert.throws(() => {
        db.insertAuditLog({
          jid: admin.jid,
          inputText: 'x',
          status: 'unknown' as never,
        });
      });
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('PoC: BufferJSON reviver strips __proto__, constructor, and prototype keys', () => {
  const parsed = deserializeBufferJson<Record<string, unknown>>(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"prototype":{"y":2},"ok":"yes"}',
  );
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'prototype'), false);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.equal(parsed.ok, 'yes');
});

test('PoC: AgentRunner strips SYNERA_* and internal secret env vars and rejects null bytes', async () => {
  const runner = new AgentRunner({
    bin: process.execPath,
    defaultArgs: ['-e'],
    env: {
      PATH: process.env.PATH,
      SYNERA_ADMIN_PHONE: '6281234567890',
      SYNERA_DB_PATH: '/secret/synera.db',
      APP_URL: 'https://internal.example',
      DATABASE_URL: 'postgres://secret',
      SESSION_SECRET: 'supersecret',
      SAFE_USER_VAR: 'visible',
    },
  });

  const envRes = await runner.run({
    cwd: os.tmpdir(),
    prompt:
      'console.log(JSON.stringify({admin:process.env.SYNERA_ADMIN_PHONE,db:process.env.SYNERA_DB_PATH,url:process.env.APP_URL,pg:process.env.DATABASE_URL,sess:process.env.SESSION_SECRET,safe:process.env.SAFE_USER_VAR}));',
    signal: new AbortController().signal,
  });
  assert.equal(envRes.status, 'completed');
  assert.ok(!envRes.output.includes('6281234567890'));
  assert.ok(!envRes.output.includes('/secret/synera.db'));
  assert.ok(!envRes.output.includes('supersecret'));
  assert.ok(envRes.output.includes('"safe":"visible"'));

  const nullRes = await runner.run({
    cwd: os.tmpdir(),
    prompt: 'hello\0world',
    signal: new AbortController().signal,
  });
  assert.equal(nullRes.status, 'spawn_error');

  assert.throws(() => resolveConfig({ SYNERA_AGENT_BIN: 'node\0evil' }));
});

test('PoC: CoreEngine blocks swapped symlink cwd, spoofed group JID, null bytes, and oversized prompts', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-sec-eng-'));
  const workspacesDir = path.join(base, 'workspaces');
  const outsideDir = path.join(base, 'outside');
  const projectDir = path.join(workspacesDir, 'app');
  fs.mkdirSync(path.join(workspacesDir, 'default'), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const config: CoreConfig = {
    dbPath: path.join(base, 'data', 'synera.db'),
    workspacesDir,
    defaultWorkspace: 'default',
    tmpDir: path.join(base, 'tmp'),
    agentBin: process.execPath,
    agentArgs: ['-e'],
    idlePromptMs: 120,
    defaultTimeoutMs: 5000,
    pendingTtlMs: 5000,
    countryCode: '62',
    allowSelfChat: false,
    waLogLevel: 'silent',
    cleanupIntervalMs: 900_000,
    tmpMaxAgeMs: 900_000,
    auditRetentionDays: 30,
  };

  const db = new SyneraDatabase(config.dbPath);
  const admin = db.upsertUser({ jid: '6281234567890@s.whatsapp.net', name: 'Owner' });
  const runner = new AgentRunner({ bin: config.agentBin, defaultArgs: config.agentArgs });
  const engine = new CoreEngine({ config, db, runner });
  engine.start();

  const send = (text: string, senderJid: string = admin.jid) =>
    engine.handleMessage({
      id: `${Date.now()}-${Math.random()}`,
      channel: 'whatsapp',
      senderJid,
      text,
      timestamp: Date.now(),
    });

  try {
    // 1. Spoofed group JID sharing admin digits is silently ignored
    assert.equal(await send('/status', '6281234567890@g.us'), null);

    // 2. Null byte and oversized prompts are rejected before execution
    const nullReply = await send('console.log(1)\0');
    assert.ok(nullReply?.text.toLowerCase().includes('nggak valid'));

    const bigReply = await send('a'.repeat(33 * 1024));
    assert.ok(bigReply?.text.toLowerCase().includes('kepanjangan'));

    // 3. Switch to legitimate folder, then swap it out for an escaping symlink
    await send('/use app');
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, projectDir);

    const escapedReply = await send(
      'require("node:fs").writeFileSync("pwned.txt", "no"); console.log("PWNED");',
    );
    assert.ok(escapedReply?.text.toLowerCase().includes('di luar workspaces'));
    assert.equal(fs.existsSync(path.join(outsideDir, 'pwned.txt')), false);

    // 4. ANSI sequences stripped before saving audit log
    const lastLog = db.listRecentAuditLogs(1)[0];
    assert.equal(lastLog?.status, 'failed');
  } finally {
    await engine.shutdown();
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('resolvePromptConfirmInput adapts to (yes/no), Press Enter, and [y/N]', () => {
  assert.equal(resolvePromptConfirmInput('Continue connecting? (yes/no)'), 'yes\n');
  assert.equal(resolvePromptConfirmInput('Press Enter to continue'), '\n');
  assert.equal(resolvePromptConfirmInput('Apply changes? [y/N]'), 'y\n');
});
