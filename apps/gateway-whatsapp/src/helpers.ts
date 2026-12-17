import fs from 'node:fs';
import path from 'node:path';
import { DisconnectReason, type WAMessageContent } from '@whiskeysockets/baileys';

export const DEFAULT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MiB

/**
 * Bounded TTL cache used for `sentMessageIds` (anti-loop) and
 * `processedMessageIds` (deduplicating Baileys retries/reconnect deliveries).
 */
export class TtlIdCache {
  private readonly store = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxSize: number;

  constructor(options: { ttlMs?: number; maxSize?: number } = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.maxSize = options.maxSize ?? 2_000;
  }

  add(id: string | null | undefined, now: number = Date.now()): void {
    if (!id) {
      return;
    }
    this.prune(now);
    if (this.store.has(id)) {
      this.store.delete(id);
    } else if (this.store.size >= this.maxSize) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(id, now + this.ttlMs);
  }

  has(id: string | null | undefined, now: number = Date.now()): boolean {
    if (!id) {
      return false;
    }
    const expiresAt = this.store.get(id);
    if (expiresAt === undefined) {
      return false;
    }
    if (expiresAt <= now) {
      this.store.delete(id);
      return false;
    }
    return true;
  }

  prune(now: number = Date.now()): void {
    for (const [id, expiresAt] of this.store.entries()) {
      if (expiresAt <= now) {
        this.store.delete(id);
      }
    }
  }

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}

function unwrapMessageContent(
  message: WAMessageContent | null | undefined,
  depth = 0,
): WAMessageContent | null {
  if (!message || depth > 5) {
    return null;
  }
  const nested =
    message.ephemeralMessage?.message ??
    message.viewOnceMessage?.message ??
    message.viewOnceMessageV2?.message ??
    message.viewOnceMessageV2Extension?.message ??
    message.documentWithCaptionMessage?.message;

  if (nested) {
    return unwrapMessageContent(nested, depth + 1);
  }
  return message;
}

export function extractMessageText(message: WAMessageContent | null | undefined): string | null {
  const content = unwrapMessageContent(message);
  if (!content) {
    return null;
  }
  const candidate =
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    content.buttonsResponseMessage?.selectedDisplayText ??
    content.listResponseMessage?.title ??
    null;

  if (typeof candidate !== 'string') {
    return null;
  }
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isDirectUserJid(jid: string | null | undefined): jid is string {
  if (!jid) {
    return false;
  }
  const lower = jid.trim().toLowerCase();
  if (!lower || lower === 'status@broadcast') {
    return false;
  }
  return lower.endsWith('@s.whatsapp.net') || lower.endsWith('@lid');
}

export function formatPairingCode(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean || raw;
}

export function normalizeMessageTimestampMs(ts: unknown): number | null {
  if (ts === null || ts === undefined) {
    return null;
  }
  let numeric: number;
  if (typeof ts === 'number') {
    numeric = ts;
  } else if (typeof ts === 'bigint') {
    numeric = Number(ts);
  } else if (
    typeof ts === 'object' &&
    'toNumber' in ts &&
    typeof (ts as { toNumber?: unknown }).toNumber === 'function'
  ) {
    numeric = (ts as { toNumber: () => number }).toNumber();
  } else {
    return null;
  }

  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  // WhatsApp timestamps are Unix seconds; convert to milliseconds
  return numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric;
}

export interface DisconnectDecision {
  action: 'stop' | 'reconnect_now' | 'reconnect_backoff';
  clearAuth: boolean;
  reason: 'logged_out' | 'replaced' | 'restart_required' | 'disconnected';
}

export function extractDisconnectStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const output = (error as { output?: { statusCode?: unknown } }).output;
  if (output && typeof output.statusCode === 'number') {
    return output.statusCode;
  }
  const data = (error as { data?: unknown }).data;
  if (typeof data === 'number') {
    return data;
  }
  return undefined;
}

export function classifyDisconnect(statusCode: number | undefined): DisconnectDecision {
  if (statusCode === DisconnectReason.loggedOut) {
    return { action: 'stop', clearAuth: true, reason: 'logged_out' };
  }
  if (statusCode === DisconnectReason.connectionReplaced) {
    return { action: 'stop', clearAuth: false, reason: 'replaced' };
  }
  if (statusCode === DisconnectReason.restartRequired) {
    return { action: 'reconnect_now', clearAuth: false, reason: 'restart_required' };
  }
  return { action: 'reconnect_backoff', clearAuth: false, reason: 'disconnected' };
}

export function computeBackoffMs(
  attempt: number,
  baseMs = 2_000,
  maxMs = 30_000,
  jitterFactor = 0,
): number {
  const safeAttempt = Math.max(0, Math.min(20, Math.floor(attempt)));
  const exp = Math.min(maxMs, baseMs * 2 ** safeAttempt);
  const clampedJitter = Math.max(-0.2, Math.min(0.2, jitterFactor));
  return Math.max(100, Math.round(exp * (1 + clampedJitter)));
}

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.diff': 'text/x-diff; charset=utf-8',
  '.patch': 'text/x-diff; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

export function resolveAttachmentMime(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'text/plain; charset=utf-8';
}

export function sanitizeAttachmentFileName(fileName: string): string {
  const base = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.length > 0 && base !== '.' && base !== '..' ? base.slice(0, 120) : 'output.txt';
}

/**
 * Confines an outgoing attachment strictly inside `tmpDir` (rejecting symlinks,
 * non-regular files, and oversized payloads) before reading it into memory.
 */
export function readConfinedAttachment(
  tmpDir: string,
  filePath: string,
  maxBytes: number = DEFAULT_MAX_ATTACHMENT_BYTES,
): { safePath: string; buffer: Buffer } {
  if (!filePath || filePath.includes('\0')) {
    throw new Error('Path lampiran tidak valid.');
  }
  const root = path.resolve(tmpDir);
  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(root);
  } catch {
    throw new Error('Direktori lampiran sementara belum tersedia.');
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error('Direktori lampiran sementara tidak valid (bukan direktori reguler).');
  }
  const realRoot = fs.realpathSync(root);
  const resolved = path.resolve(filePath);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

  let realParent: string;
  try {
    realParent = fs.realpathSync(path.dirname(resolved));
  } catch {
    throw new Error('Lampiran di luar direktori sementara ditolak.');
  }
  if (realParent !== realRoot && !realParent.startsWith(prefix)) {
    throw new Error('Lampiran di luar direktori sementara ditolak.');
  }

  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error('Lampiran harus berupa file reguler (bukan symlink).');
  }

  const realFile = fs.realpathSync(resolved);
  if (!realFile.startsWith(prefix)) {
    throw new Error('Lampiran di luar direktori sementara ditolak.');
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(realFile, flags);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error('Lampiran harus berupa file reguler (bukan symlink).');
    }
    if (fstat.size > maxBytes) {
      throw new Error(`Ukuran lampiran melebihi batas (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    }
    const buffer = fs.readFileSync(fd);
    return { safePath: realFile, buffer };
  } finally {
    fs.closeSync(fd);
  }
}
