import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../config.js';
import { deserializeBufferJson, serializeBufferJson } from '../storage/buffer-json.js';
import { detectInteractivePrompt, stripAnsi } from './ansi.js';
import { splitArgs } from './args.js';
import { isLid, normalizeLid, normalizePhoneToJid, normalizeSenderId } from './jid.js';
import { formatAdaptiveOutput } from './output.js';

test('stripAnsi removes ANSI SGR/CSI/OSC sequences and collapses spinner CR overwrites', () => {
  const colored = '\u001b[32mOK\u001b[0m \u001b[1;33m182\u001b[39;22m';
  assert.equal(stripAnsi(colored), 'OK 182');

  const osc = '\u001b]8;;https://example.com\u0007click\u001b]8;;\u0007';
  assert.equal(stripAnsi(osc), 'click');

  const spinner = 'Loading 10%\rLoading 50%\rLoading 100%\r\nDone!';
  assert.equal(stripAnsi(spinner), 'Loading 100%\nDone!');
});

test('detectInteractivePrompt catches common prompts and ignores regular output', () => {
  assert.equal(detectInteractivePrompt('Build selesai.\nLanjut push? [y/N] '), 'Lanjut push? [y/N]');
  assert.equal(detectInteractivePrompt('Overwrite .env? (yes/no)'), 'Overwrite .env? (yes/no)');
  assert.equal(detectInteractivePrompt('Press Enter to continue'), 'Press Enter to continue');
  assert.equal(detectInteractivePrompt('? Pilih mode deploy?'), '? Pilih mode deploy?');
  assert.equal(detectInteractivePrompt('Do you want to apply this patch?'), 'Do you want to apply this patch?');

  assert.equal(detectInteractivePrompt('Compiled successfully in 1.2s'), null);
  assert.equal(detectInteractivePrompt('Visit https://example.com/auth?code=123'), null);
  assert.equal(detectInteractivePrompt('const x = cond ? a : b;'), null);
  assert.equal(detectInteractivePrompt('   \n  '), null);
});

test('JID and LID normalization handles Indonesian numbers, devices, and @lid', () => {
  assert.equal(normalizePhoneToJid('0812-3456-7890'), '6281234567890@s.whatsapp.net');
  assert.equal(normalizePhoneToJid('+62 812 3456 7890'), '6281234567890@s.whatsapp.net');
  assert.equal(normalizePhoneToJid('6281234567890:14@s.whatsapp.net'), '6281234567890@s.whatsapp.net');
  assert.equal(normalizePhoneToJid('006281234567890'), '6281234567890@s.whatsapp.net');
  assert.throws(() => normalizePhoneToJid('123'), /8 sampai 16/);
  assert.throws(() => normalizePhoneToJid('999111@lid'), /bukan @lid/);

  assert.equal(normalizeLid('123456789:4@lid'), '123456789@lid');
  assert.equal(isLid('123456@lid'), true);
  assert.equal(isLid('628123456@s.whatsapp.net'), false);
  assert.equal(normalizeSenderId('123456:2@lid'), '123456@lid');
  assert.equal(normalizeSenderId('08123456789'), '628123456789@s.whatsapp.net');
});

test('splitArgs parses quoted and escaped flags without a shell', () => {
  assert.deepEqual(splitArgs('--mode fast --msg "hello world" \'single arg\''), [
    '--mode',
    'fast',
    '--msg',
    'hello world',
    'single arg',
  ]);
  assert.deepEqual(splitArgs('   '), []);
});

test('resolveConfig treats empty env strings as defaults and parses numeric fields', () => {
  const cfg = resolveConfig(
    {
      SYNERA_DB_PATH: ':memory:',
      SYNERA_AGENT_ARGS: '--flag "val 1"',
      SYNERA_IDLE_PROMPT_MS: '150',
      SYNERA_COUNTRY_CODE: '',
    },
    '/tmp',
  );
  assert.equal(cfg.dbPath, ':memory:');
  assert.deepEqual(cfg.agentArgs, ['--flag', 'val 1']);
  assert.equal(cfg.idlePromptMs, 150);
  assert.equal(cfg.countryCode, '62');
});

test('BufferJSON codec round-trips Buffer, Uint8Array, and Baileys-style legacy buffer objects', () => {
  const secret = Buffer.from([0, 1, 2, 254, 255, 42]);
  const pub = new Uint8Array([10, 20, 30, 40]);
  const payload = {
    noiseKey: { private: secret, public: pub },
    registrationId: 9001,
    nested: [{ raw: Buffer.from('signal-key', 'utf8') }],
  };

  const json = serializeBufferJson(payload);
  assert.ok(json.includes(secret.toString('base64')));
  assert.ok(json.includes(Buffer.from(pub).toString('base64')));

  const revived = deserializeBufferJson<typeof payload>(json);
  assert.ok(Buffer.isBuffer(revived.noiseKey.private));
  assert.ok(Buffer.isBuffer(revived.noiseKey.public));
  assert.deepEqual(revived.noiseKey.private, secret);
  assert.deepEqual(Buffer.from(revived.noiseKey.public), Buffer.from(pub));
  assert.equal(revived.registrationId, 9001);
  assert.equal(revived.nested[0]?.raw.toString('utf8'), 'signal-key');
});

test('formatAdaptiveOutput keeps < 15 lines inline and writes attachment for >= 15 lines', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-out-test-'));
  try {
    const shortPayload = formatAdaptiveOutput('62812@s.whatsapp.net', 'line 1\nline 2\nline 3', {
      tmpDir,
    });
    assert.equal(shortPayload.attachment, undefined);
    assert.equal(shortPayload.text.split('\n').length, 3);

    const longText = Array.from({ length: 20 }, (_, i) => `baris ke-${i + 1}`).join('\n');
    const longPayload = formatAdaptiveOutput('62812@s.whatsapp.net', longText, {
      tmpDir,
      filePrefix: 'build',
      fileExt: 'txt',
    });
    assert.ok(longPayload.attachment);
    assert.ok(longPayload.text.split('\n').length <= 3);
    assert.equal(longPayload.attachment.fileName, 'build.txt');
    const saved = fs.readFileSync(longPayload.attachment.filePath, 'utf8');
    assert.ok(saved.includes('baris ke-1'));
    assert.ok(saved.includes('baris ke-20'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
