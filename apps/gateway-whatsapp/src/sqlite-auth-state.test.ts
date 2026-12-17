import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SyneraDatabase } from '@synera/core';
import { proto } from '@whiskeysockets/baileys';
import { baileysSafeCodec, isAuthRegistered, useSyneraAuthState } from './sqlite-auth-state.js';

function createTempDb() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-auth-test-'));
  const db = new SyneraDatabase(path.join(base, 'synera.db'));
  return {
    db,
    cleanup() {
      db.close();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

test('useSyneraAuthState initializes fresh creds, persists BufferJSON binary data, and reports registration', async () => {
  const { db, cleanup } = createTempDb();
  try {
    assert.equal(isAuthRegistered(db), false);

    const handle1 = useSyneraAuthState(db);
    assert.equal(handle1.state.creds.registered, false);
    assert.ok(handle1.state.creds.noiseKey.public instanceof Uint8Array);

    const origNoisePub = Buffer.from(handle1.state.creds.noiseKey.public);
    handle1.state.creds.registered = true;
    handle1.state.creds.me = { id: '6281111111111:2@s.whatsapp.net', name: 'SYNERA Bot' };
    await handle1.saveCreds();

    assert.equal(isAuthRegistered(db), true);

    const handle2 = useSyneraAuthState(db);
    assert.equal(handle2.state.creds.registered, true);
    assert.equal(handle2.state.creds.me?.id, '6281111111111:2@s.whatsapp.net');
    assert.ok(Buffer.from(handle2.state.creds.noiseKey.public).equals(origNoisePub));
  } finally {
    cleanup();
  }
});

test('useSyneraAuthState isolates sender-key vs sender-key-memory, revives app-state-sync-key, and supports message-secret & listing', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const { state } = useSyneraAuthState(db);
    const secretBytes = new Uint8Array([1, 2, 3, 4, 255]);
    const syncKeyData = proto.Message.AppStateSyncKeyData.create({
      keyData: new Uint8Array([9, 8, 7, 6]),
      timestamp: 123456,
    });

    await state.keys.set({
      'sender-key': {
        'grp::alice': new Uint8Array([10, 20, 30]),
      },
      'sender-key-memory': {
        'grp::bob': { 'alice@s.whatsapp.net': true },
      },
      'app-state-sync-key': {
        'key-1': syncKeyData,
      },
      'message-secret': {
        'msg-1': { secret: secretBytes, timestampS: 1_700_000_000 },
      },
      'pre-key': {
        '1': { public: new Uint8Array([11]), private: new Uint8Array([22]) },
        '2': { public: new Uint8Array([33]), private: new Uint8Array([44]) },
      },
    });

    // Prefix collision check
    const senderKeyIds: string[] = [];
    for await (const id of state.keys.listIds!('sender-key')) {
      senderKeyIds.push(id);
    }
    assert.deepEqual(senderKeyIds, ['grp::alice']);

    const senderMemIds: string[] = [];
    for await (const id of state.keys.listIds!('sender-key-memory')) {
      senderMemIds.push(id);
    }
    assert.deepEqual(senderMemIds, ['grp::bob']);

    // Revival of app-state-sync-key
    const syncKeys = await state.keys.get('app-state-sync-key', ['key-1', 'missing']);
    assert.ok(syncKeys['key-1'] instanceof proto.Message.AppStateSyncKeyData);
    assert.ok(Buffer.from(syncKeys['key-1'].keyData!).equals(Buffer.from([9, 8, 7, 6])));
    assert.equal(syncKeys['missing'], undefined);

    // message-secret round-trip
    const secrets = await state.keys.get('message-secret', ['msg-1']);
    assert.ok(secrets['msg-1']);
    assert.ok(secrets['msg-1'].secret instanceof Uint8Array);
    assert.ok(Buffer.from(secrets['msg-1'].secret).equals(Buffer.from(secretBytes)));
    assert.equal(secrets['msg-1'].timestampS, 1_700_000_000);

    // list() returns all pre-keys
    const listedPreKeys: string[] = [];
    for await (const [id, val] of state.keys.list!('pre-key')) {
      assert.ok(val.public);
      listedPreKeys.push(id);
    }
    assert.deepEqual(listedPreKeys.sort(), ['1', '2']);

    // Delete single key via null
    await state.keys.set({ 'pre-key': { '1': null } });
    const afterDelete = await state.keys.get('pre-key', ['1', '2']);
    assert.equal(afterDelete['1'], undefined);
    assert.ok(afterDelete['2']);
  } finally {
    cleanup();
  }
});

test('baileysSafeCodec drops __proto__/constructor/prototype and clear/clearAll preserve users, sessions, and audit logs', async () => {
  const parsed = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"prototype":{"y":2},"safe":42}',
    baileysSafeCodec.reviver,
  ) as Record<string, unknown>;
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'prototype'), false);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.equal(parsed.safe, 42);

  const { db, cleanup } = createTempDb();
  try {
    const admin = db.upsertUser({ jid: '6281234567890@s.whatsapp.net', name: 'Owner' });
    db.upsertSession({ jid: admin.jid, activeCwd: '/tmp' });
    db.insertAuditLog({ jid: admin.jid, inputText: '/status', status: 'success' });

    const handle = useSyneraAuthState(db);
    handle.state.creds.registered = true;
    await handle.saveCreds();
    await handle.state.keys.set({
      'pre-key': { '7': { public: new Uint8Array([1]), private: new Uint8Array([2]) } },
    });

    // clear() removes signal keys while keeping creds intact
    await handle.state.keys.clear!();
    assert.equal(isAuthRegistered(db), true);
    const remainingKeys = await handle.state.keys.get('pre-key', ['7']);
    assert.equal(remainingKeys['7'], undefined);

    // clearAll() wipes creds too without touching app tables
    await handle.clearAll();
    assert.equal(isAuthRegistered(db), false);
    const stats = db.getStats();
    assert.equal(stats.authStateKeyCount, 0);
    assert.equal(stats.userCount, 1);
    assert.equal(stats.sessionCount, 1);
    assert.equal(stats.auditLogCount, 1);
  } finally {
    cleanup();
  }
});
