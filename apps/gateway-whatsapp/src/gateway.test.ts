import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgentRunner,
  CoreEngine,
  SyneraDatabase,
  normalizePairPhone,
  type CoreConfig,
  type OutgoingPayload,
} from '@synera/core';
import {
  DisconnectReason,
  type AnyMessageContent,
  type BaileysEventMap,
  type MiscMessageGenerationOptions,
  type WAMessage,
} from '@whiskeysockets/baileys';
import {
  createWhatsAppGateway,
  type GatewaySocket,
  type GatewayStatusEvent,
} from './gateway.js';
import {
  TtlIdCache,
  classifyDisconnect,
  computeBackoffMs,
  extractDisconnectStatusCode,
  extractMessageText,
  formatPairingCode,
  isDirectUserJid,
  normalizeMessageTimestampMs,
  readConfinedAttachment,
  resolveAttachmentMime,
  sanitizeAttachmentFileName,
} from './helpers.js';
import { isAuthRegistered } from './sqlite-auth-state.js';

interface SentRecord {
  jid: string;
  content: AnyMessageContent;
  id: string;
}

class MockSocket implements GatewaySocket {
  private readonly emitter = new EventEmitter();
  user?: { id?: string; lid?: string; name?: string };
  sent: SentRecord[] = [];
  pairingCalls: string[] = [];
  ended = false;
  pairingHandler?: (phone: string) => Promise<string>;
  sendHandler?: (
    jid: string,
    content: AnyMessageContent,
    id: string,
    options?: MiscMessageGenerationOptions,
  ) => Promise<void>;
  private seq = 0;

  ev = {
    on: <K extends keyof BaileysEventMap>(
      event: K,
      listener: (arg: BaileysEventMap[K]) => void,
    ): void => {
      this.emitter.on(event, listener);
    },
  };

  emit<K extends keyof BaileysEventMap>(event: K, arg: BaileysEventMap[K]): void {
    this.emitter.emit(event, arg);
  }

  async sendMessage(
    jid: string,
    content: AnyMessageContent,
    options?: MiscMessageGenerationOptions,
  ): Promise<WAMessage> {
    this.seq += 1;
    const id = options?.messageId ?? `SENT_${this.seq}`;
    if (this.sendHandler) {
      await this.sendHandler(jid, content, id, options);
    }
    this.sent.push({ jid, content, id });
    return {
      key: { remoteJid: jid, fromMe: true, id },
    } as WAMessage;
  }

  async requestPairingCode(phoneNumber: string): Promise<string> {
    this.pairingCalls.push(phoneNumber);
    if (this.pairingHandler) {
      return this.pairingHandler(phoneNumber);
    }
    return 'AB12CD34';
  }

  end(): void {
    this.ended = true;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeMessage(overrides: {
  id?: string;
  remoteJid?: string;
  remoteJidAlt?: string;
  fromMe?: boolean;
  text?: string;
  timestampSec?: number;
}): WAMessage {
  return {
    key: {
      id: overrides.id ?? `MSG_${Math.random().toString(36).slice(2)}`,
      remoteJid: overrides.remoteJid ?? '6281234567890@s.whatsapp.net',
      remoteJidAlt: overrides.remoteJidAlt,
      fromMe: overrides.fromMe ?? false,
    },
    messageTimestamp: overrides.timestampSec ?? Math.floor(Date.now() / 1000),
    message: {
      conversation: overrides.text ?? '/status',
    },
  } as WAMessage;
}

function createFixture(opts?: {
  allowSelfChat?: boolean;
  pairPhone?: string;
  maxMessageAgeSec?: number;
  adminLid?: string;
  adminJid?: string;
  botUser?: { id?: string; lid?: string };
}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-gw-test-'));
  const workspacesDir = path.join(base, 'workspaces');
  const defaultDir = path.join(workspacesDir, 'default');
  const tmpDir = path.join(base, 'tmp');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const config: CoreConfig = {
    dbPath: path.join(base, 'data', 'synera.db'),
    workspacesDir,
    defaultWorkspace: 'default',
    tmpDir,
    agentBin: process.execPath,
    agentArgs: ['-e'],
    idlePromptMs: 120,
    defaultTimeoutMs: 5_000,
    pendingTtlMs: 5_000,
    countryCode: '62',
    allowSelfChat: opts?.allowSelfChat ?? false,
    waLogLevel: 'silent',
    cleanupIntervalMs: 900_000,
    tmpMaxAgeMs: 900_000,
    auditRetentionDays: 30,
  };

  const db = new SyneraDatabase(config.dbPath);
  const admin = db.upsertUser({
    jid: opts?.adminJid ?? '6281234567890@s.whatsapp.net',
    lid: opts?.adminLid,
    name: 'Raka',
  });
  db.upsertSession({ jid: admin.jid, activeCwd: fs.realpathSync(defaultDir) });

  const runner = new AgentRunner({
    bin: config.agentBin,
    defaultArgs: config.agentArgs,
    idlePromptMs: config.idlePromptMs,
    defaultTimeoutMs: config.defaultTimeoutMs,
    killGraceMs: 200,
  });

  const proactive: OutgoingPayload[] = [];
  const engine = new CoreEngine({
    config,
    db,
    runner,
    onProactiveMessage: (payload) => {
      proactive.push(payload);
    },
  });
  engine.start();

  const sockets: MockSocket[] = [];
  const qrs: string[] = [];
  const pairingCodes: Array<{ formatted: string; raw: string }> = [];
  const statuses: GatewayStatusEvent[] = [];
  const logs: string[] = [];

  const gateway = createWhatsAppGateway({
    config,
    db,
    engine,
    pairPhone: opts?.pairPhone,
    allowSelfChat: opts?.allowSelfChat,
    maxMessageAgeSec: opts?.maxMessageAgeSec ?? 300,
    backoffBaseMs: 20,
    backoffMaxMs: 50,
    fetchVersion: false,
    socketFactory: () => {
      const sock = new MockSocket();
      sock.user = opts?.botUser ?? { id: '6282222222222:1@s.whatsapp.net', lid: '999000@lid' };
      sockets.push(sock);
      return sock;
    },
    onQr: (qr) => qrs.push(qr),
    onPairingCode: (formatted, raw) => pairingCodes.push({ formatted, raw }),
    onStatus: (ev) => statuses.push(ev),
    onLog: (msg) => logs.push(msg),
  });

  const cleanup = async () => {
    await gateway.stop();
    await engine.shutdown();
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  };

  return {
    base,
    tmpDir,
    config,
    db,
    admin,
    engine,
    gateway,
    sockets,
    qrs,
    pairingCodes,
    statuses,
    logs,
    proactive,
    cleanup,
  };
}

test('gateway helpers: cache, text extraction, formatting, disconnect classification, and attachment confinement', () => {
  // TtlIdCache TTL & maxSize eviction
  const cache = new TtlIdCache({ ttlMs: 100, maxSize: 2 });
  cache.add('a', 1_000);
  cache.add('b', 1_010);
  assert.equal(cache.has('a', 1_050), true);
  assert.equal(cache.has('a', 1_100), false); // expired
  cache.add('c', 1_100);
  cache.add('d', 1_110); // b is already expired, size stays 2
  cache.add('e', 1_120); // evicts oldest live ('c')
  assert.equal(cache.has('c', 1_120), false);
  assert.equal(cache.has('d', 1_120), true);
  assert.equal(cache.has('e', 1_120), true);

  // extractMessageText across wrappers
  assert.equal(extractMessageText({ conversation: '  halo  ' }), 'halo');
  assert.equal(extractMessageText({ extendedTextMessage: { text: '/status' } }), '/status');
  assert.equal(
    extractMessageText({ ephemeralMessage: { message: { conversation: 'ephem' } } }),
    'ephem',
  );
  assert.equal(
    extractMessageText({
      viewOnceMessageV2: { message: { imageMessage: { caption: 'foto' } } },
    }),
    'foto',
  );
  assert.equal(
    extractMessageText({
      documentWithCaptionMessage: { message: { documentMessage: { caption: 'dok' } } },
    }),
    'dok',
  );
  assert.equal(extractMessageText({ conversation: '   ' }), null);

  // JID & pairing code formatting
  assert.equal(isDirectUserJid('628123@s.whatsapp.net'), true);
  assert.equal(isDirectUserJid('12345@lid'), true);
  assert.equal(isDirectUserJid('120363@g.us'), false);
  assert.equal(isDirectUserJid('status@broadcast'), false);
  assert.equal(isDirectUserJid('123@newsletter'), false);

  assert.equal(formatPairingCode('ab12cd34'), 'AB12-CD34');
  assert.equal(normalizePairPhone('+62 812-3456-7890', '62'), '6281234567890');
  assert.equal(normalizePairPhone('081234567890', '62'), '6281234567890');
  assert.throws(() => normalizePairPhone('123', '62'));

  // Timestamp normalization
  assert.equal(normalizeMessageTimestampMs(1_700_000_000), 1_700_000_000_000);
  assert.equal(normalizeMessageTimestampMs(1_700_000_000_500n), 1_700_000_000_500);
  assert.equal(normalizeMessageTimestampMs({ toNumber: () => 1_700_000_001 }), 1_700_000_001_000);

  // Disconnect classification & backoff
  assert.equal(extractDisconnectStatusCode({ output: { statusCode: 401 } }), 401);
  assert.deepEqual(classifyDisconnect(DisconnectReason.loggedOut), {
    action: 'stop',
    clearAuth: true,
    reason: 'logged_out',
  });
  assert.deepEqual(classifyDisconnect(DisconnectReason.connectionReplaced), {
    action: 'stop',
    clearAuth: false,
    reason: 'replaced',
  });
  assert.deepEqual(classifyDisconnect(DisconnectReason.restartRequired), {
    action: 'reconnect_now',
    clearAuth: false,
    reason: 'restart_required',
  });
  assert.equal(classifyDisconnect(DisconnectReason.connectionClosed).action, 'reconnect_backoff');
  assert.equal(classifyDisconnect(DisconnectReason.badSession).action, 'reconnect_backoff');

  assert.equal(computeBackoffMs(0, 2_000, 30_000, 0), 2_000);
  assert.equal(computeBackoffMs(3, 2_000, 30_000, 0), 16_000);
  assert.equal(computeBackoffMs(10, 2_000, 30_000, 0), 30_000);

  // MIME & filename sanitization
  assert.equal(resolveAttachmentMime('out.diff'), 'text/x-diff; charset=utf-8');
  assert.equal(resolveAttachmentMime('out.txt'), 'text/plain; charset=utf-8');
  assert.equal(sanitizeAttachmentFileName('../../evil file!.txt'), 'evil_file_.txt');

  // readConfinedAttachment rejects symlink, outside path, symlinked tmpDir, oversized file
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-attach-test-'));
  const tmpDir = path.join(base, 'tmp');
  const outside = path.join(base, 'secret.txt');
  const symTmp = path.join(base, 'sym-tmp');
  fs.mkdirSync(tmpDir, { mode: 0o700 });
  fs.writeFileSync(outside, 'TOP_SECRET');
  fs.symlinkSync(tmpDir, symTmp);
  const inside = path.join(tmpDir, 'ok.txt');
  const insideLink = path.join(tmpDir, 'link.txt');
  fs.writeFileSync(inside, 'hello');
  fs.symlinkSync(outside, insideLink);

  try {
    const ok = readConfinedAttachment(tmpDir, inside, 100);
    assert.equal(ok.buffer.toString('utf8'), 'hello');
    assert.throws(() => readConfinedAttachment(tmpDir, insideLink, 100), /symlink/i);
    assert.throws(() => readConfinedAttachment(tmpDir, outside, 100), /luar direktori/i);
    assert.throws(() => readConfinedAttachment(symTmp, inside, 100), /tidak valid/i);
    assert.throws(() => readConfinedAttachment(tmpDir, inside, 2), /melebihi batas/i);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('gateway filters groups, append sync, fromMe, strangers, stale messages, duplicates, and replies to admin PN & LID with auto-link', async () => {
  const fx = createFixture();
  try {
    await fx.gateway.start();
    const sock = fx.sockets[0]!;
    sock.emit('connection.update', { connection: 'open' });
    assert.equal(fx.gateway.isConnected(), true);

    // 1. Historical append sync ignored
    sock.emit('messages.upsert', {
      type: 'append',
      messages: [makeMessage({ id: 'HIST_1', text: '/status' })],
    });

    // 2. Group, broadcast, newsletter, fromMe (allowSelfChat=false), unknown sender, stale message
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        makeMessage({ id: 'GRP_1', remoteJid: '120363000@g.us', text: '/status' }),
        makeMessage({ id: 'BC_1', remoteJid: 'status@broadcast', text: '/status' }),
        makeMessage({ id: 'NL_1', remoteJid: '999@newsletter', text: '/status' }),
        makeMessage({ id: 'SELF_1', fromMe: true, text: '/status' }),
        makeMessage({ id: 'STR_1', remoteJid: '6289999999999@s.whatsapp.net', text: '/status' }),
        makeMessage({
          id: 'STALE_1',
          text: '/status',
          timestampSec: Math.floor(Date.now() / 1000) - 600,
        }),
      ],
    });

    // 3. Non-admin LID with remoteJidAlt must NOT auto-link or reply
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        makeMessage({
          id: 'STR_LID',
          remoteJid: '555666@lid',
          remoteJidAlt: '6289999999999@s.whatsapp.net',
          text: '/status',
        }),
      ],
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fx.sockets[0]!.sent.length, 0);
    assert.equal(fx.db.getUserByLid('555666@lid'), null);

    // 4. Admin PN DM -> replies & deduplicates exact retry of same msgId
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [makeMessage({ id: 'ADM_1', text: '/status' })],
    });
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [makeMessage({ id: 'ADM_1', text: '/status' })],
    });

    await waitFor(() => sock.sent.length === 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sock.sent.length, 1);
    assert.equal(sock.sent[0]!.jid, fx.admin.jid);
    assert.ok('text' in sock.sent[0]!.content && sock.sent[0]!.content.text.includes('Raka'));

    // 5. Echo of gateway's own sent message ID is ignored
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [makeMessage({ id: sock.sent[0]!.id, text: '/status' })],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sock.sent.length, 1);

    // 6. Admin LID DM with remoteJidAlt -> auto-links LID and replies in original @lid thread
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        makeMessage({
          id: 'ADM_LID_1',
          remoteJid: '112233@lid',
          remoteJidAlt: '6281234567890:4@s.whatsapp.net',
          text: '/status',
        }),
      ],
    });
    await waitFor(() => sock.sent.length === 2);
    assert.equal(sock.sent[1]!.jid, '112233@lid');
    assert.equal(fx.db.getUserByJid(fx.admin.jid)?.lid, '112233@lid');

    // 7. Subsequent @lid-only DM (even with :device suffix) resolves and replies to canonical @lid
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [makeMessage({ id: 'ADM_LID_2', remoteJid: '112233:2@lid', text: '/status' })],
    });
    await waitFor(() => sock.sent.length === 3);
    assert.equal(sock.sent[2]!.jid, '112233@lid');
  } finally {
    await fx.cleanup();
  }
});

test('gateway allowSelfChat processes only own self-chat and ignores third-party fromMe and echoed replies', async () => {
  const fx = createFixture({
    allowSelfChat: true,
    adminJid: '6282222222222@s.whatsapp.net',
    botUser: { id: '6282222222222:5@s.whatsapp.net', lid: '444555@lid' },
  });
  try {
    await fx.gateway.start();
    const sock = fx.sockets[0]!;
    sock.emit('connection.update', { connection: 'open' });

    // fromMe to a third party is ignored even when allowSelfChat=true
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        makeMessage({
          id: 'OUT_FRIEND',
          remoteJid: '6287777777777@s.whatsapp.net',
          fromMe: true,
          text: '/status',
        }),
      ],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sock.sent.length, 0);

    // Simulate concurrent echo arriving BEFORE sendMessage resolves (via pre-tracked messageId)
    let echoed = false;
    sock.sendHandler = async (_jid, _content, id) => {
      if (!echoed) {
        echoed = true;
        sock.emit('messages.upsert', {
          type: 'notify',
          messages: [
            makeMessage({
              id,
              remoteJid: '6282222222222@s.whatsapp.net',
              fromMe: true,
              text: '/status',
            }),
          ],
        });
      }
    };

    // fromMe to own chat (matching sock.user.id) is processed once despite concurrent echo
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        makeMessage({
          id: 'SELF_OK',
          remoteJid: '6282222222222@s.whatsapp.net',
          fromMe: true,
          text: '/status',
        }),
      ],
    });
    await waitFor(() => sock.sent.length === 1);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sock.sent.length, 1);

    // Echo of the bot's own reply (with fromMe: true) is ignored
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        makeMessage({
          id: sock.sent[0]!.id,
          remoteJid: '6282222222222@s.whatsapp.net',
          fromMe: true,
          text: 'echo',
        }),
      ],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sock.sent.length, 1);
  } finally {
    await fx.cleanup();
  }
});

test('gateway sends long output attachment and deletes temp file, and rejects unsafe attachment paths without deleting them', async () => {
  const fx = createFixture();
  try {
    await fx.gateway.start();
    const sock = fx.sockets[0]!;
    sock.emit('connection.update', { connection: 'open' });

    // 1. Long output (>= 15 lines) triggers summary text + document + temp file cleanup
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        makeMessage({
          id: 'LONG_1',
          text: 'for (let i = 1; i <= 20; i++) console.log("BARIS_" + i);',
        }),
      ],
    });
    await waitFor(() => sock.sent.length === 2, 4_000);
    assert.ok('text' in sock.sent[0]!.content);
    assert.ok('document' in sock.sent[1]!.content);
    const doc = sock.sent[1]!.content as { document: Buffer; fileName: string; mimetype: string };
    assert.ok(doc.document.toString('utf8').includes('BARIS_20'));
    assert.equal(doc.mimetype, 'text/plain; charset=utf-8');
    // Temp file cleaned up immediately after send
    assert.deepEqual(fs.readdirSync(fx.tmpDir), []);

    // 2. Unsafe attachment path outside tmpDir is NOT read or deleted, sends fallback text
    const outsideFile = path.join(fx.base, 'do-not-delete.txt');
    fs.writeFileSync(outsideFile, 'PRIVATE_DATA');
    await fx.gateway.sendPayload({
      recipientJid: fx.admin.jid,
      text: 'Ringkasan',
      attachment: { filePath: outsideFile, fileName: 'secret.txt' },
    });
    assert.equal(fs.existsSync(outsideFile), true);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'PRIVATE_DATA');
    assert.equal(sock.sent.length, 3);
    const fallback = sock.sent[2]!.content as { text: string };
    assert.ok(fallback.text.includes('Ringkasan'));
    assert.ok(fallback.text.includes('lampiran detail gagal dikirim'));

    // 3. When text succeeds and document send fails, fallback does NOT duplicate summary text
    const validFile = path.join(fx.tmpDir, 'synera-faildoc.txt');
    fs.writeFileSync(validFile, 'DETAILS');
    sock.sendHandler = async (_jid, content) => {
      if ('document' in content) {
        throw new Error('upload failed');
      }
    };
    await fx.gateway.sendPayload({
      recipientJid: fx.admin.jid,
      text: 'Ringkasan unik',
      attachment: { filePath: validFile, fileName: 'details.txt' },
    });
    sock.sendHandler = undefined;
    assert.equal(sock.sent.length, 5);
    assert.equal((sock.sent[3]!.content as { text: string }).text, 'Ringkasan unik');
    const noteOnly = (sock.sent[4]!.content as { text: string }).text;
    assert.equal(noteOnly.includes('Ringkasan unik'), false);
    assert.ok(noteOnly.includes('lampiran detail gagal dikirim'));
    assert.equal(fs.existsSync(validFile), false);
  } finally {
    await fx.cleanup();
  }
});

test('gateway pairing flow supports 1-HP pairing code, QR mode, and fallback to QR on error', async () => {
  // 1. Pairing code mode (requested once across multiple QR updates)
  const fxCode = createFixture({ pairPhone: '0812-3456-7890' });
  try {
    await fxCode.gateway.start();
    const sock = fxCode.sockets[0]!;
    sock.emit('connection.update', { qr: 'QR_1' });
    sock.emit('connection.update', { qr: 'QR_2' });
    await waitFor(() => fxCode.pairingCodes.length === 1);
    assert.deepEqual(sock.pairingCalls, ['6281234567890']);
    assert.equal(fxCode.pairingCodes[0]!.formatted, 'AB12-CD34');
    assert.equal(fxCode.qrs.length, 0);
  } finally {
    await fxCode.cleanup();
  }

  // 2. QR mode (no pairPhone)
  const fxQr = createFixture();
  try {
    await fxQr.gateway.start();
    fxQr.sockets[0]!.emit('connection.update', { qr: 'QR_ONLY' });
    assert.deepEqual(fxQr.qrs, ['QR_ONLY']);
    assert.equal(fxQr.pairingCodes.length, 0);
  } finally {
    await fxQr.cleanup();
  }

  // 3. Pairing code failure falls back to QR (and subsequent QR refreshes too)
  const fxFallback = createFixture({ pairPhone: '6281234567890' });
  try {
    await fxFallback.gateway.start();
    const sock = fxFallback.sockets[0]!;
    sock.pairingHandler = async () => {
      throw new Error('rate limited');
    };
    sock.emit('connection.update', { qr: 'QR_FALLBACK_1' });
    await waitFor(() => fxFallback.qrs.length === 1);
    sock.emit('connection.update', { qr: 'QR_FALLBACK_2' });
    assert.deepEqual(fxFallback.qrs, ['QR_FALLBACK_1', 'QR_FALLBACK_2']);
  } finally {
    await fxFallback.cleanup();
  }
});

test('gateway handles 515 reconnect (ignoring stale socket), 401 loggedOut (clears auth), 440 replaced (keeps auth), and LID events', async () => {
  // 1. 515 restartRequired reconnects and ignores stale socket events
  const fx515 = createFixture();
  try {
    await fx515.gateway.start();
    const sock1 = fx515.sockets[0]!;
    sock1.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } as unknown as Error, date: new Date() },
    });
    await waitFor(() => fx515.sockets.length === 2, 2_000);
    const sock2 = fx515.sockets[1]!;

    // Event emitted on stale sock1 must be ignored
    sock1.emit('messages.upsert', {
      type: 'notify',
      messages: [makeMessage({ id: 'STALE_SOCK_MSG', text: '/status' })],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sock1.sent.length, 0);
    assert.equal(sock2.sent.length, 0);

    // messaging-history.set fills missing LID for known admin only (ignores stranger)
    sock2.emit('messaging-history.set', {
      chats: [],
      contacts: [],
      messages: [],
      isLatest: false,
      lidPnMappings: [
        { pn: '6289999999999@s.whatsapp.net', lid: '888003@lid' },
        { pn: '6281234567890@s.whatsapp.net', lid: '888004@lid' },
      ],
    });
    assert.equal(fx515.db.getUserByLid('888003@lid'), null);
    assert.equal(fx515.db.getUserByJid(fx515.admin.jid)?.lid, '888004@lid');

    // Live lid-mapping.update updates known admin LID (still ignores stranger)
    sock2.emit('lid-mapping.update', {
      pn: '6289999999999@s.whatsapp.net',
      lid: '888001@lid',
    });
    assert.equal(fx515.db.getUserByLid('888001@lid'), null);

    sock2.emit('lid-mapping.update', {
      pn: '6281234567890@s.whatsapp.net',
      lid: '888002@lid',
    });
    assert.equal(fx515.db.getUserByJid(fx515.admin.jid)?.lid, '888002@lid');

    // Subsequent stale messaging-history.set must NOT overwrite the active LID
    sock2.emit('messaging-history.set', {
      chats: [],
      contacts: [],
      messages: [],
      isLatest: false,
      lidPnMappings: [{ pn: '6281234567890@s.whatsapp.net', lid: '888005@lid' }],
    });
    assert.equal(fx515.db.getUserByJid(fx515.admin.jid)?.lid, '888002@lid');
  } finally {
    await fx515.cleanup();
  }

  // 2. 401 loggedOut clears wa_auth_state and resolves 'logged_out'
  const fx401 = createFixture();
  try {
    fx401.db.setAuthState('creds', { registered: true });
    assert.equal(isAuthRegistered(fx401.db), true);
    await fx401.gateway.start();
    const stopPromise = fx401.gateway.waitUntilStopped();
    fx401.sockets[0]!.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } as unknown as Error, date: new Date() },
    });
    assert.equal(await stopPromise, 'logged_out');
    assert.equal(isAuthRegistered(fx401.db), false);
    assert.equal(fx401.db.getStats().authStateKeyCount, 0);
  } finally {
    await fx401.cleanup();
  }

  // 3. 440 connectionReplaced keeps wa_auth_state and resolves 'replaced'
  const fx440 = createFixture();
  try {
    fx440.db.setAuthState('creds', { registered: true });
    await fx440.gateway.start();
    const stopPromise = fx440.gateway.waitUntilStopped();
    fx440.sockets[0]!.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionReplaced } } as unknown as Error, date: new Date() },
    });
    assert.equal(await stopPromise, 'replaced');
    assert.equal(isAuthRegistered(fx440.db), true);
  } finally {
    await fx440.cleanup();
  }
});
