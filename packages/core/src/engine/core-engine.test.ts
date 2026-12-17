import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRunner } from '../agent/agent-runner.js';
import { SyneraDatabase } from '../storage/database.js';
import type { CoreConfig, OutgoingPayload } from '../types.js';
import { CoreEngine } from './core-engine.js';

function createFixture(overrides?: Partial<CoreConfig>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-engine-test-'));
  const workspacesDir = path.join(base, 'workspaces');
  const defaultDir = path.join(workspacesDir, 'default');
  const demoDir = path.join(workspacesDir, 'demo-app');
  const tmpDir = path.join(base, 'tmp');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.mkdirSync(demoDir, { recursive: true });

  const config: CoreConfig = {
    dbPath: path.join(base, 'synera.db'),
    workspacesDir,
    defaultWorkspace: 'default',
    tmpDir,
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
    ...overrides,
  };

  const db = new SyneraDatabase(config.dbPath);
  const admin = db.upsertUser({
    jid: '6281234567890@s.whatsapp.net',
    lid: '778899@lid',
    name: 'Raka',
  });
  db.upsertSession({ jid: admin.jid, activeCwd: fs.realpathSync(defaultDir) });

  const proactive: OutgoingPayload[] = [];
  const runner = new AgentRunner({
    bin: config.agentBin,
    defaultArgs: config.agentArgs,
    idlePromptMs: config.idlePromptMs,
    defaultTimeoutMs: config.defaultTimeoutMs,
    killGraceMs: 200,
  });

  const engine = new CoreEngine({
    config,
    db,
    runner,
    onProactiveMessage: (payload) => {
      proactive.push(payload);
    },
  });
  engine.start();

  const send = (text: string, senderJid: string = admin.jid) =>
    engine.handleMessage({
      id: `${Date.now()}-${Math.random()}`,
      channel: 'cli',
      senderJid,
      text,
      timestamp: Date.now(),
    });

  const cleanup = async () => {
    await engine.shutdown();
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  };

  return { base, demoDir, config, db, admin, proactive, engine, send, cleanup };
}

test('CoreEngine ignores unknown senders and handles @lid, /use, traversal, and coding execution', async () => {
  const fx = createFixture();
  try {
    // Unknown sender gets completely ignored
    const stranger = await fx.send('/status', '6289999999999@s.whatsapp.net');
    assert.equal(stranger, null);

    // @lid resolves to canonical admin JID
    const status = await fx.send('/status', '778899@lid');
    assert.ok(status);
    assert.equal(status.recipientJid, fx.admin.jid);
    assert.ok(status.text.includes('Raka'));
    assert.ok(status.text.includes('default'));

    // /use lists folders and switches cleanly
    const listed = await fx.send('/use');
    assert.ok(listed?.text.includes('demo-app'));

    const switched = await fx.send('/use demo-app');
    assert.ok(switched?.text.includes('demo-app'));

    // Traversal blocked
    const blocked = await fx.send('/use ../../etc');
    assert.ok(blocked?.text.toLowerCase().includes('gagal'));

    // Execute a coding task inside demo-app creating a file
    const execReply = await fx.send(
      'require("node:fs").writeFileSync("hello.txt", "dari-synera"); console.log("FILE_CREATED");',
    );
    assert.ok(execReply?.text.includes('FILE_CREATED'));
    assert.equal(fs.readFileSync(path.join(fx.demoDir, 'hello.txt'), 'utf8'), 'dari-synera');

    const logs = fx.db.listRecentAuditLogs(5);
    assert.equal(logs[0]?.status, 'success');
  } finally {
    await fx.cleanup();
  }
});

test('CoreEngine bridges interactive PTY prompt to 1 / 2 / 3 confirmation flow', async () => {
  const fx = createFixture({ idlePromptMs: 120, pendingTtlMs: 5000 });
  try {
    const promptScript = `
      for (let i = 1; i <= 18; i++) console.log('context line ' + i);
      process.stdout.write('Lanjut simpan? [y/N] ');
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => {
        if (d.trim() === 'y') { console.log('SAVED_OK'); process.exit(0); }
        process.exit(1);
      });
    `;

    const runPromise = fx.send(promptScript);

    // Wait for proactive prompt notification
    for (let i = 0; i < 40 && fx.proactive.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(fx.proactive.length, 1);
    assert.ok(fx.proactive[0]?.text.includes('Lanjut simpan? [y/N]'));
    assert.ok(fx.proactive[0]?.text.includes('Balas *1*'));

    // Option 2 sends detail attachment without consuming the pending action
    const detailReply = await fx.send('2');
    assert.ok(detailReply?.attachment);
    assert.ok(fx.db.getActivePendingAction(fx.admin.jid));

    // Option 1 accepts and lets the PTY finish
    const acceptReply = await fx.send('1');
    assert.ok(acceptReply?.text.toLowerCase().includes('lanjut'));

    const finalReply = await runPromise;
    assert.ok(finalReply);
    assert.equal(fx.db.getActivePendingAction(fx.admin.jid), null);
    // Output had > 18 lines, so final reply attaches full file with SAVED_OK
    assert.ok(finalReply.attachment);
    const full = fs.readFileSync(finalReply.attachment.filePath, 'utf8');
    assert.ok(full.includes('SAVED_OK'));
  } finally {
    await fx.cleanup();
  }
});

test('CoreEngine /cancel stops running PTY without duplicate reply and records cancelled audit log', async () => {
  const fx = createFixture();
  try {
    const runPromise = fx.send('console.log("RUNNING"); setInterval(() => {}, 1000);');
    await new Promise((r) => setTimeout(r, 150));

    const cancelReply = await fx.send('/cancel');
    assert.ok(cancelReply?.text.toLowerCase().includes('stop'));

    const runReply = await runPromise;
    assert.equal(runReply, null);

    const logs = fx.db.listRecentAuditLogs(1);
    assert.equal(logs[0]?.status, 'cancelled');
  } finally {
    await fx.cleanup();
  }
});

test('CoreEngine auto-cancels PTY prompt when pending TTL expires', async () => {
  const fx = createFixture({ idlePromptMs: 100, pendingTtlMs: 250 });
  try {
    const runReply = await fx.send(
      'process.stdout.write("Proceed? [y/N] "); process.stdin.resume();',
    );
    assert.ok(runReply?.text.toLowerCase().includes('batas waktu'));
    assert.equal(fx.db.getActivePendingAction(fx.admin.jid), null);
    assert.equal(fx.db.listRecentAuditLogs(1)[0]?.status, 'cancelled');
  } finally {
    await fx.cleanup();
  }
});
