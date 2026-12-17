import fs from 'node:fs';
import {
  AgentRunner,
  CoreEngine,
  MaintenanceScheduler,
  SyneraDatabase,
  normalizePairPhone,
  normalizePhoneToJid,
  type CoreConfig,
} from '@synera/core';
import {
  createWhatsAppGateway,
  isAuthRegistered,
  type WhatsAppGateway,
} from '@synera/gateway-whatsapp';

export interface StartOptions {
  config: CoreConfig;
  pairPhone?: string;
  allowSelfChat?: boolean;
  resetAuth?: boolean;
}

export async function runStart(options: StartOptions): Promise<number> {
  const { config } = options;
  if (config.dbPath !== ':memory:' && !fs.existsSync(config.dbPath)) {
    console.error('Database belum ketemu. Jalankan `synera init` dulu ya!');
    return 1;
  }

  const rawPairPhone = options.pairPhone ?? config.waPairPhone;
  let pairPhoneDigits: string | undefined;
  if (rawPairPhone?.trim()) {
    pairPhoneDigits = normalizePairPhone(rawPairPhone, config.countryCode);
  }

  const allowSelfChat = options.allowSelfChat ?? config.allowSelfChat;
  const db = new SyneraDatabase(config.dbPath);
  let maintenance: MaintenanceScheduler | null = null;
  let engine: CoreEngine | null = null;

  try {
    const users = db.listUsers();
    if (users.length === 0) {
      console.error('Belum ada admin terdaftar. Jalankan `synera init` dulu ya!');
      return 1;
    }

  if (options.resetAuth) {
    const removed = db.clearAllAuthState();
    console.log(`Kredensial WhatsApp lama dibersihkan (${removed} entri). Siap pairing ulang!`);
  }

  const alreadyRegistered = isAuthRegistered(db);
  if (pairPhoneDigits && alreadyRegistered) {
    console.log(
      'Catatan: sesi WhatsApp sudah tersimpan, langsung menyambung tanpa pairing ulang (pakai `--reset-auth` jika ingin menautkan ulang).',
    );
  } else if (pairPhoneDigits && !allowSelfChat) {
    const pairJid = normalizePhoneToJid(pairPhoneDigits, config.countryCode);
    if (users.some((u) => u.jid === pairJid)) {
      console.log(
        'Peringatan: nomor `--pair-phone` sama dengan nomor admin. Pastikan ini memang nomor WA bot (atau aktifkan `--allow-self-chat` jika memakai 1 nomor).',
      );
    }
  }

  const runner = new AgentRunner({
    bin: config.agentBin,
    defaultArgs: config.agentArgs,
    idlePromptMs: config.idlePromptMs,
    defaultTimeoutMs: config.defaultTimeoutMs,
  });

  let gateway: WhatsAppGateway | null = null;
  engine = new CoreEngine({
    config,
    db,
    runner,
    onProactiveMessage: async (payload) => {
      if (gateway) {
        await gateway.sendPayload(payload);
      }
    },
  });

  const recovery = engine.start();
  maintenance = new MaintenanceScheduler({
    db,
    tmpDir: config.tmpDir,
    intervalMs: config.cleanupIntervalMs,
    tmpMaxAgeMs: config.tmpMaxAgeMs,
    auditRetentionDays: config.auditRetentionDays,
    onError: (err) => {
      console.error(
        `Maintenance ringan gagal: ${err instanceof Error ? err.message : String(err)}`,
      );
    },
  });
  const initialMaint = maintenance.start();

  gateway = createWhatsAppGateway({
    config,
    db,
    engine,
    pairPhone: pairPhoneDigits,
    allowSelfChat,
  });

  const pairingMode = alreadyRegistered
    ? 'sesi tersimpan'
    : pairPhoneDigits
      ? `pairing code (1 HP · ${pairPhoneDigits})`
      : 'QR code terminal';

  console.log('=== SYNERA v0.1.0-alpha (Single-Process Gateway) ===');
  console.log(`Admin terdaftar : ${users.length}`);
  console.log(`Workspaces      : ${config.workspacesDir}`);
  console.log(`Agent CLI       : ${config.agentBin}`);
  console.log(`Mode pairing    : ${pairingMode}`);
  console.log(`Self-chat       : ${allowSelfChat ? 'aktif' : 'nonaktif (disarankan untuk 2 nomor)'}`);
  if (recovery.clearedPtyPrompts > 0) {
    console.log(`Recovery        : ${recovery.clearedPtyPrompts} prompt PTY lama dibersihkan`);
  }
  if (
    initialMaint &&
    (initialMaint.prunedPending > 0 ||
      initialMaint.prunedAuditLogs > 0 ||
      initialMaint.removedTempFiles > 0)
  ) {
    console.log(
      `Cleanup awal    : ${initialMaint.removedTempFiles} file tmp, ${initialMaint.prunedPending} pending, ${initialMaint.prunedAuditLogs} audit log`,
    );
  }
  console.log('Tekan Ctrl+C untuk berhenti dengan aman.\n');

  let shuttingDown = false;
  const shutdown = async (signalLabel: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`\nMenerima ${signalLabel}, menghentikan SYNERA dengan aman...`);
    maintenance?.stop();
    await gateway?.stop();
  };

  const onSigInt = (): void => {
    void shutdown('SIGINT');
  };
  const onSigTerm = (): void => {
    void shutdown('SIGTERM');
  };
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    await gateway.start();
    const reason = await gateway.waitUntilStopped();
    return reason === 'logged_out' || reason === 'replaced' ? 1 : 0;
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  }
  } finally {
    maintenance?.stop();
    if (engine) {
      await engine.shutdown();
    }
    db.close();
  }
}
