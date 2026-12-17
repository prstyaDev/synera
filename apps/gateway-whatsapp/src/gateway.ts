import crypto from 'node:crypto';
import fs from 'node:fs';
import makeWASocket, {
  Browsers,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  makeCacheableSignalKeyStore,
  type AnyMessageContent,
  type AuthenticationState,
  type BaileysEventMap,
  type MiscMessageGenerationOptions,
  type WAMessage,
} from '@whiskeysockets/baileys';
import {
  isLid,
  normalizeLid,
  normalizePairPhone,
  normalizePhoneToJid,
  normalizeSenderId,
  stripAnsi,
  type CoreConfig,
  type CoreEngine,
  type OutgoingPayload,
  type SyneraDatabase,
} from '@synera/core';
import pino, { type Logger } from 'pino';
import qrcode from 'qrcode-terminal';
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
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
import { useSyneraAuthState } from './sqlite-auth-state.js';

export interface GatewaySocketEvents {
  on<K extends keyof BaileysEventMap>(event: K, listener: (arg: BaileysEventMap[K]) => void): void;
}

export interface GatewaySocket {
  ev: GatewaySocketEvents;
  user?: { id?: string; lid?: string; name?: string };
  sendMessage: (
    jid: string,
    content: AnyMessageContent,
    options?: MiscMessageGenerationOptions,
  ) => Promise<WAMessage | undefined>;
  requestPairingCode: (phoneNumber: string, customPairingCode?: string) => Promise<string>;
  end: (error?: Error) => void;
}

export interface SocketFactoryContext {
  auth: AuthenticationState;
  logger: Logger;
  version?: [number, number, number];
}

export type SocketFactory = (ctx: SocketFactoryContext) => GatewaySocket | Promise<GatewaySocket>;

export type GatewayStopReason = 'stopped' | 'logged_out' | 'replaced';

export type GatewayStatusEvent =
  | { type: 'connecting' }
  | { type: 'open'; meJid?: string }
  | { type: 'reconnecting'; delayMs: number; attempt: number; reason: string }
  | { type: 'stopped'; reason: GatewayStopReason };

export interface WhatsAppGatewayOptions {
  config: CoreConfig;
  db: SyneraDatabase;
  engine: CoreEngine;
  pairPhone?: string;
  allowSelfChat?: boolean;
  maxMessageAgeSec?: number;
  maxAttachmentBytes?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  fetchVersion?: boolean;
  socketFactory?: SocketFactory;
  onQr?: (qr: string) => void;
  onPairingCode?: (formattedCode: string, rawCode: string) => void;
  onStatus?: (event: GatewayStatusEvent) => void;
  onLog?: (message: string) => void;
}

export interface WhatsAppGateway {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  sendPayload: (payload: OutgoingPayload, overrideJid?: string) => Promise<void>;
  isConnected: () => boolean;
  waitUntilStopped: () => Promise<GatewayStopReason>;
}

function defaultSocketFactory(ctx: SocketFactoryContext): GatewaySocket {
  const sock = makeWASocket({
    version: ctx.version,
    auth: {
      creds: ctx.auth.creds,
      keys: makeCacheableSignalKeyStore(ctx.auth.keys, ctx.logger),
    },
    logger: ctx.logger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
  });
  return sock as unknown as GatewaySocket;
}

function normalizeMaybeId(
  value: string | null | undefined,
  countryCode: string,
): string | null {
  if (!value) {
    return null;
  }
  try {
    return normalizeSenderId(value, countryCode);
  } catch {
    return null;
  }
}

function formatError(err: unknown): string {
  return stripAnsi(err instanceof Error ? err.message : String(err)).slice(0, 300);
}

function renderQrToTerminal(qr: string, log: (msg: string) => void): void {
  log('\nScan QR code ini dari WhatsApp (Perangkat Tertaut -> Tautkan perangkat):');
  qrcode.generate(qr, { small: true }, (ascii) => {
    log(ascii);
  });
}

function renderPairingCodeToTerminal(formatted: string, log: (msg: string) => void): void {
  log(
    [
      '',
      '=== Kode Pairing WhatsApp (untuk 1 HP) ===',
      `Kode: ${formatted}`,
      'Di WhatsApp / WhatsApp Business nomor bot:',
      '1. Buka menu Perangkat Tertaut -> Tautkan perangkat',
      '2. Pilih "Tautkan dengan nomor telepon saja"',
      `3. Masukkan kode: ${formatted}`,
      '==========================================',
      '',
    ].join('\n'),
  );
}

/**
 * Single-process Baileys WhatsApp gateway backed by SYNERA's SQLite `wa_auth_state`.
 * Supports both QR pairing and 8-char pairing code, JID/LID auto-linking for known admins,
 * 2-number isolation (`fromMe` ignored by default), bounded anti-loop/dedupe caches,
 * and automatic temporary attachment cleanup.
 */
export function createWhatsAppGateway(options: WhatsAppGatewayOptions): WhatsAppGateway {
  const { config, db, engine } = options;
  const allowSelfChat = options.allowSelfChat ?? config.allowSelfChat;
  const maxMessageAgeMs = (options.maxMessageAgeSec ?? 300) * 1_000;
  const maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  const backoffBaseMs = options.backoffBaseMs ?? 2_000;
  const backoffMaxMs = options.backoffMaxMs ?? 30_000;
  const shouldFetchVersion = options.fetchVersion ?? !options.socketFactory;
  const socketFactory = options.socketFactory ?? defaultSocketFactory;
  const log = options.onLog ?? ((msg: string) => console.log(msg));

  const rawPairPhone = options.pairPhone ?? config.waPairPhone;
  const pairPhoneDigits = rawPairPhone?.trim()
    ? normalizePairPhone(rawPairPhone, config.countryCode)
    : undefined;

  const logger = pino({ level: config.waLogLevel });
  const sentMessageIds = new TtlIdCache({ ttlMs: 10 * 60 * 1_000, maxSize: 2_000 });
  const processedMessageIds = new TtlIdCache({ ttlMs: 10 * 60 * 1_000, maxSize: 2_000 });
  const lastReplyJidByAdmin = new Map<string, string>();

  let currentSocket: GatewaySocket | null = null;
  let connected = false;
  let started = false;
  let stopped = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempt = 0;
  let resolveStopped!: (reason: GatewayStopReason) => void;
  const stoppedPromise = new Promise<GatewayStopReason>((resolve) => {
    resolveStopped = resolve;
  });

  const finishStop = (reason: GatewayStopReason): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    connected = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const sock = currentSocket;
    currentSocket = null;
    if (sock) {
      try {
        sock.end(undefined);
      } catch {
        // Ignore socket teardown errors
      }
    }
    options.onStatus?.({ type: 'stopped', reason });
    resolveStopped(reason);
  };

  /**
   * Auto-links a `@lid` ONLY to an already-registered admin whose canonical
   * `@s.whatsapp.net` JID matches `pnCandidate`. Never creates a new user or
   * reassigns a LID that already belongs to another user.
   */
  const tryAutoLinkLid = (
    pnCandidate: string | null | undefined,
    lidCandidate: string | null | undefined,
    allowOverwrite = true,
  ): void => {
    if (!pnCandidate || !lidCandidate || !isLid(lidCandidate)) {
      return;
    }
    let canonicalPn: string;
    let canonicalLid: string;
    try {
      canonicalPn = normalizePhoneToJid(pnCandidate, config.countryCode);
      canonicalLid = normalizeLid(lidCandidate);
    } catch {
      return;
    }

    const admin = db.getUserByJid(canonicalPn);
    if (!admin || admin.role !== 'admin' || admin.lid === canonicalLid) {
      return;
    }
    if (!allowOverwrite && admin.lid) {
      return;
    }
    const existingOwner = db.getUserByLid(canonicalLid);
    if (existingOwner && existingOwner.jid !== admin.jid) {
      return;
    }
    try {
      db.linkUserLid(admin.jid, canonicalLid);
    } catch {
      // Ignore UNIQUE race safely
    }
  };

  const isOwnSelfChat = (
    remoteJid: string,
    remoteJidAlt: string | undefined,
    sock: GatewaySocket,
  ): boolean => {
    const mePn = normalizeMaybeId(sock.user?.id, config.countryCode);
    const meLid = normalizeMaybeId(sock.user?.lid, config.countryCode);
    const targets = [
      normalizeMaybeId(remoteJid, config.countryCode),
      normalizeMaybeId(remoteJidAlt, config.countryCode),
    ].filter((v): v is string => v !== null);

    if (targets.length === 0 || (!mePn && !meLid)) {
      return false;
    }
    return targets.some((t) => (mePn !== null && t === mePn) || (meLid !== null && t === meLid));
  };

  const cleanupTempAttachment = (filePath: string | null): void => {
    if (!filePath) {
      return;
    }
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Periodic maintenance will catch any lingering file
    }
  };

  const sendTracked = async (
    sock: GatewaySocket,
    jid: string,
    content: AnyMessageContent,
  ): Promise<void> => {
    const preId = generateMessageIDV2(sock.user?.id);
    sentMessageIds.add(preId);
    const sent = await sock.sendMessage(jid, content, { messageId: preId });
    if (sent?.key?.id && sent.key.id !== preId) {
      sentMessageIds.add(sent.key.id);
    }
  };

  const sendPayload = async (payload: OutgoingPayload, overrideJid?: string): Promise<void> => {
    const sock = currentSocket;
    let confinedPath: string | null = null;

    if (payload.attachment) {
      // Resolve confinement before checking socket so unsafe paths are never deleted
      let textSent = false;
      try {
        const checked = readConfinedAttachment(
          config.tmpDir,
          payload.attachment.filePath,
          maxAttachmentBytes,
        );
        confinedPath = checked.safePath;
        if (!sock) {
          return;
        }
        const targetJid =
          overrideJid ?? lastReplyJidByAdmin.get(payload.recipientJid) ?? payload.recipientJid;
        if (!isDirectUserJid(targetJid)) {
          return;
        }

        await sendTracked(sock, targetJid, { text: payload.text });
        textSent = true;

        const safeName = sanitizeAttachmentFileName(payload.attachment.fileName);
        await sendTracked(sock, targetJid, {
          document: checked.buffer,
          fileName: safeName,
          mimetype: resolveAttachmentMime(safeName),
          caption: payload.attachment.caption,
        });
        return;
      } catch (err) {
        log(`Gagal mengirim lampiran: ${formatError(err)}`);
        if (sock) {
          const targetJid =
            overrideJid ?? lastReplyJidByAdmin.get(payload.recipientJid) ?? payload.recipientJid;
          if (isDirectUserJid(targetJid)) {
            const fallbackText = textSent
              ? '(Catatan: lampiran detail gagal dikirim.)'
              : `${payload.text}\n(Catatan: lampiran detail gagal dikirim.)`;
            try {
              await sendTracked(sock, targetJid, { text: fallbackText });
            } catch {
              // Ignore fallback delivery errors if socket dropped mid-send
            }
          }
        }
        return;
      } finally {
        cleanupTempAttachment(confinedPath);
      }
    }

    if (!sock) {
      return;
    }
    const targetJid =
      overrideJid ?? lastReplyJidByAdmin.get(payload.recipientJid) ?? payload.recipientJid;
    if (!isDirectUserJid(targetJid)) {
      return;
    }
    await sendTracked(sock, targetJid, { text: payload.text });
  };

  const handleUpsertMessage = (msg: WAMessage, sock: GatewaySocket): void => {
    const key = msg.key;
    if (!key || !msg.message || msg.messageStubType) {
      return;
    }

    const msgId = key.id ?? undefined;
    if (msgId && (sentMessageIds.has(msgId) || processedMessageIds.has(msgId))) {
      return;
    }

    const remoteJid = key.remoteJid;
    if (!isDirectUserJid(remoteJid)) {
      // Abaikan grup (@g.us), broadcast, status, dan newsletter
      return;
    }

    const remoteJidAlt = key.remoteJidAlt;
    if (key.fromMe) {
      if (!allowSelfChat || !isOwnSelfChat(remoteJid, remoteJidAlt, sock)) {
        return;
      }
    }

    // Drop stale messages queued long before connect so old `/cancel` or `1` won't fire
    if (maxMessageAgeMs > 0) {
      const tsMs = normalizeMessageTimestampMs(msg.messageTimestamp);
      if (tsMs !== null && Date.now() - tsMs > maxMessageAgeMs) {
        return;
      }
    }

    const text = extractMessageText(msg.message);
    if (!text) {
      return;
    }

    // Auto-link @lid <-> @s.whatsapp.net when WhatsApp provides the alternate JID
    if (isLid(remoteJid) && remoteJidAlt && !isLid(remoteJidAlt)) {
      tryAutoLinkLid(remoteJidAlt, remoteJid);
    } else if (!isLid(remoteJid) && remoteJidAlt && isLid(remoteJidAlt)) {
      tryAutoLinkLid(remoteJid, remoteJidAlt);
    }

    // Prefer canonical PN when available so CoreEngine matches even before LID is linked
    const senderCandidate =
      isLid(remoteJid) && remoteJidAlt && isDirectUserJid(remoteJidAlt)
        ? remoteJidAlt
        : remoteJid;

    const canonicalSender = normalizeMaybeId(senderCandidate, config.countryCode);
    const admin = canonicalSender ? db.resolveAdminUser(canonicalSender) : null;
    if (!admin) {
      // Abaikan nomor di luar allowlist tanpa balasan (dan jangan isi cache dedupe)
      return;
    }

    if (msgId) {
      processedMessageIds.add(msgId);
    }

    // Remember canonical thread JID (without :device suffix) for replies & proactive prompts
    const replyJid = normalizeMaybeId(remoteJid, config.countryCode) ?? remoteJid;
    lastReplyJidByAdmin.set(admin.jid, replyJid);

    const incoming = {
      id: msgId ?? crypto.randomUUID(),
      channel: 'whatsapp' as const,
      senderJid: senderCandidate,
      text,
      timestamp: normalizeMessageTimestampMs(msg.messageTimestamp) ?? Date.now(),
    };

    // Dispatch non-blocking so `/cancel` and `1/2/3` aren't delayed by a running task
    void engine
      .handleMessage(incoming)
      .then((reply) => {
        if (reply) {
          return sendPayload(reply, replyJid);
        }
        return undefined;
      })
      .catch((err) => {
        log(`Error memproses pesan WA: ${formatError(err)}`);
      });
  };

  const scheduleReconnect = (delayMs: number, reason: string): void => {
    if (stopped || reconnectTimer) {
      return;
    }
    const attempt = reconnectAttempt;
    options.onStatus?.({ type: 'reconnecting', delayMs, attempt, reason });
    log(`Menyambung ulang WhatsApp dalam ${(delayMs / 1000).toFixed(1)} dtk (${reason})...`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped) {
        void connect();
      }
    }, delayMs);
  };

  let cachedVersion: [number, number, number] | undefined;

  const connect = async (): Promise<void> => {
    if (stopped) {
      return;
    }

    const authHandle = useSyneraAuthState(db);
    let version = cachedVersion;
    if (!version && shouldFetchVersion) {
      try {
        const latest = await fetchLatestBaileysVersion({
          signal: AbortSignal.timeout(8_000),
        });
        version = latest.version;
        cachedVersion = version;
      } catch {
        // Fall back to Baileys' bundled default version if offline
      }
    }

    if (stopped) {
      return;
    }

    let sock: GatewaySocket;
    try {
      sock = await socketFactory({
        auth: authHandle.state,
        logger,
        version,
      });
    } catch (err) {
      log(`Gagal membuka socket WhatsApp: ${formatError(err)}`);
      const delay = computeBackoffMs(reconnectAttempt, backoffBaseMs, backoffMaxMs);
      reconnectAttempt += 1;
      scheduleReconnect(delay, 'socket_init_error');
      return;
    }

    if (stopped) {
      try {
        sock.end(undefined);
      } catch {
        // Ignore teardown errors
      }
      return;
    }

    currentSocket = sock;
    let pairingRequested = false;
    let pairingFailed = false;

    sock.ev.on('creds.update', () => {
      if (currentSocket !== sock) {
        return;
      }
      void authHandle.saveCreds().catch((err) => {
        log(`Gagal menyimpan kredensial WA: ${formatError(err)}`);
      });
    });

    sock.ev.on('lid-mapping.update', (mapping) => {
      if (currentSocket !== sock) {
        return;
      }
      tryAutoLinkLid(mapping.pn, mapping.lid, true);
    });

    sock.ev.on('messaging-history.set', (history) => {
      if (currentSocket !== sock || !history.lidPnMappings) {
        return;
      }
      for (const mapping of history.lidPnMappings) {
        // Only fill missing LIDs from history sync so older records never clobber an active LID
        tryAutoLinkLid(mapping.pn, mapping.lid, false);
      }
    });

    sock.ev.on('connection.update', (update) => {
      if (stopped || currentSocket !== sock) {
        return;
      }

      if (update.connection === 'connecting') {
        options.onStatus?.({ type: 'connecting' });
      }

      if (update.qr && !authHandle.state.creds.registered) {
        const qr = update.qr;
        if (pairPhoneDigits && !pairingFailed) {
          if (!pairingRequested) {
            pairingRequested = true;
            void sock
              .requestPairingCode(pairPhoneDigits)
              .then((rawCode) => {
                if (stopped || currentSocket !== sock) {
                  return;
                }
                const formatted = formatPairingCode(rawCode);
                if (options.onPairingCode) {
                  options.onPairingCode(formatted, rawCode);
                } else {
                  renderPairingCodeToTerminal(formatted, log);
                }
              })
              .catch((err) => {
                if (stopped || currentSocket !== sock) {
                  return;
                }
                pairingFailed = true;
                log(
                  `Gagal meminta pairing code (${formatError(err)}). Menampilkan QR sebagai cadangan.`,
                );
                if (options.onQr) {
                  options.onQr(qr);
                } else {
                  renderQrToTerminal(qr, log);
                }
              });
          }
        } else if (options.onQr) {
          options.onQr(qr);
        } else {
          renderQrToTerminal(qr, log);
        }
      }

      if (update.connection === 'open') {
        connected = true;
        reconnectAttempt = 0;
        const meJid = sock.user?.id ? stripAnsi(sock.user.id) : undefined;
        log(`WhatsApp terhubung! SYNERA siap menerima chat${meJid ? ` (${meJid})` : ''}.`);
        options.onStatus?.({ type: 'open', meJid });
      }

      if (update.connection === 'close') {
        connected = false;
        const statusCode = extractDisconnectStatusCode(update.lastDisconnect?.error);
        const decision = classifyDisconnect(statusCode);

        if (decision.action === 'stop') {
          if (decision.clearAuth) {
            log('Sesi WhatsApp telah keluar (logged out). Kredensial lama dibersihkan; jalankan ulang `synera start` untuk pairing lagi.');
            void authHandle
              .clearAll()
              .catch(() => undefined)
              .finally(() => finishStop('logged_out'));
          } else {
            log('Koneksi WhatsApp digantikan perangkat/proses lain (connection replaced). Menghentikan gateway agar tidak saling menendang.');
            finishStop('replaced');
          }
          return;
        }

        if (decision.action === 'reconnect_now') {
          reconnectAttempt = 0;
          scheduleReconnect(300, decision.reason);
          return;
        }

        const jitter = (crypto.randomBytes(1)[0]! / 255) * 0.3 - 0.15;
        const delay = computeBackoffMs(reconnectAttempt, backoffBaseMs, backoffMaxMs, jitter);
        reconnectAttempt += 1;
        scheduleReconnect(delay, decision.reason);
      }
    });

    sock.ev.on('messages.upsert', (upsert) => {
      if (stopped || currentSocket !== sock) {
        return;
      }
      if (upsert.type !== 'notify') {
        // Skip historical sync ('append') so restarting never replays old commands
        return;
      }
      for (const msg of upsert.messages) {
        handleUpsertMessage(msg, sock);
      }
    });
  };

  return {
    async start(): Promise<void> {
      if (started) {
        return;
      }
      started = true;
      await connect();
    },

    async stop(): Promise<void> {
      finishStop('stopped');
    },

    sendPayload,

    isConnected(): boolean {
      return connected;
    },

    waitUntilStopped(): Promise<GatewayStopReason> {
      return stoppedPromise;
    },
  };
}
