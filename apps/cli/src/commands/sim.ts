import crypto from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';
import {
  AgentRunner,
  CoreEngine,
  SyneraDatabase,
  normalizeSenderId,
  stripAnsi,
  type CoreConfig,
  type OutgoingPayload,
} from '@synera/core';

export interface SimOptions {
  config: CoreConfig;
  from?: string;
}

function resolveSimSender(db: SyneraDatabase, config: CoreConfig, from?: string): string {
  if (from && from.trim()) {
    return normalizeSenderId(from.trim(), config.countryCode);
  }
  const users = db.listUsers();
  const firstAdmin = users[0];
  if (!firstAdmin) {
    throw new Error('Belum ada admin terdaftar. Jalankan `synera init` dulu ya!');
  }
  return firstAdmin.jid;
}

function formatOutgoing(payload: OutgoingPayload): string {
  const safeText = stripAnsi(payload.text);
  const lines = [`synera > ${safeText.replace(/\n/g, '\n         ')}`];
  if (payload.attachment) {
    lines.push(
      `         [lampiran: ${stripAnsi(payload.attachment.fileName)} -> ${payload.attachment.filePath}]`,
    );
  }
  return lines.join('\n');
}

export async function runOneShotExec(options: SimOptions & { prompt: string }): Promise<number> {
  const { config, prompt, from } = options;
  if (!prompt.trim()) {
    console.error('Isi perintahnya dulu ya. Contoh: `synera exec "/status"`');
    return 1;
  }
  if (config.dbPath !== ':memory:' && !fs.existsSync(config.dbPath)) {
    console.error('Database belum ketemu. Jalankan `synera init` dulu ya!');
    return 1;
  }

  const db = new SyneraDatabase(config.dbPath);
  const runner = new AgentRunner({
    bin: config.agentBin,
    defaultArgs: config.agentArgs,
    idlePromptMs: config.idlePromptMs,
    defaultTimeoutMs: config.defaultTimeoutMs,
  });

  const engine = new CoreEngine({
    config,
    db,
    runner,
    onProactiveMessage: (payload) => {
      console.log(formatOutgoing(payload));
    },
  });

  engine.start();
  try {
    const senderJid = resolveSimSender(db, config, from);
    const reply = await engine.handleMessage({
      id: crypto.randomUUID(),
      channel: 'cli',
      senderJid,
      text: prompt,
      timestamp: Date.now(),
    });

    if (reply === null) {
      console.log('(tidak ada balasan — nomor belum terdaftar atau pesan dibatalkan)');
      return 0;
    }

    console.log(formatOutgoing(reply));
    return 0;
  } finally {
    await engine.shutdown();
    db.close();
  }
}

export async function runInteractiveSim(options: SimOptions): Promise<number> {
  const { config, from } = options;
  if (config.dbPath !== ':memory:' && !fs.existsSync(config.dbPath)) {
    console.error('Database belum ketemu. Jalankan `synera init` dulu ya!');
    return 1;
  }

  const db = new SyneraDatabase(config.dbPath);
  let senderJid: string;
  try {
    senderJid = resolveSimSender(db, config, from);
  } catch (err) {
    db.close();
    throw err;
  }
  const runner = new AgentRunner({
    bin: config.agentBin,
    defaultArgs: config.agentArgs,
    idlePromptMs: config.idlePromptMs,
    defaultTimeoutMs: config.defaultTimeoutMs,
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'kamu > ',
  });

  const printAsync = (payload: OutgoingPayload | null): void => {
    if (!payload) {
      return;
    }
    if (process.stdout.isTTY) {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
    }
    console.log(formatOutgoing(payload));
    if (process.stdout.isTTY) {
      rl.prompt(true);
    }
  };

  const engine = new CoreEngine({
    config,
    db,
    runner,
    onProactiveMessage: printAsync,
  });

  let recovery: ReturnType<CoreEngine['start']>;
  try {
    recovery = engine.start();
  } catch (err) {
    rl.close();
    db.close();
    throw err;
  }
  console.log('=== SYNERA Local Chat Simulator ===');
  console.log(`Pengirim  : ${senderJid}`);
  console.log(`Agent CLI : ${config.agentBin}`);
  if (recovery.clearedPtyPrompts > 0) {
    console.log(`Info      : ${recovery.clearedPtyPrompts} prompt PTY lama dibersihkan.`);
  }
  console.log('Ketik `/help` buat lihat perintah, atau `exit` / Ctrl+C buat keluar.\n');
  if (process.stdout.isTTY) {
    rl.prompt();
  }

  let shutdownPromise: Promise<void> | null = null;
  const inFlight = new Set<Promise<void>>();

  const shutdown = (abortActive: boolean): Promise<void> => {
    if (shutdownPromise) {
      if (abortActive) {
        void engine.shutdown();
      }
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      rl.close();
      if (!abortActive && inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight));
      }
      console.log('\nOke, sampai jumpa! SYNERA lagi beresin proses aktif dulu...');
      await engine.shutdown();
      db.close();
    })();
    return shutdownPromise;
  };

  const onSigInt = (): void => {
    void shutdown(true);
  };
  process.on('SIGINT', onSigInt);

  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        if (process.stdout.isTTY) {
          rl.prompt();
        }
        return;
      }
      if (trimmed === 'exit' || trimmed === 'quit') {
        void shutdown(true).then(resolve);
        return;
      }

      // Dispatch without blocking readline so `/cancel` and `1/2/3` work while PTY runs
      const job = engine
        .handleMessage({
          id: crypto.randomUUID(),
          channel: 'cli',
          senderJid,
          text: trimmed,
          timestamp: Date.now(),
        })
        .then(printAsync)
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          printAsync({ recipientJid: senderJid, text: `Ups, ada error internal: ${msg}` });
        })
        .finally(() => {
          inFlight.delete(job);
        });
      inFlight.add(job);

      if (process.stdout.isTTY) {
        rl.prompt();
      }
    });

    rl.on('close', () => {
      void shutdown(false).then(resolve);
    });
  });

  process.off('SIGINT', onSigInt);
  return 0;
}
