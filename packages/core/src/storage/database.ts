import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  AuditLogRecord,
  AuditStatus,
  DatabaseStats,
  JsonCodec,
  NewAuditLog,
  NewPendingAction,
  PendingActionKind,
  PendingActionRecord,
  SessionRecord,
  UserRecord,
  UserRole,
} from '../types.js';
import { chmodFileIfExists, ensurePrivateDir } from '../utils/fs-safe.js';
import {
  bufferJsonCodec,
  deserializeBufferJson,
  serializeBufferJson,
} from './buffer-json.js';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  jid TEXT PRIMARY KEY,
  lid TEXT UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  jid TEXT PRIMARY KEY,
  active_cwd TEXT NOT NULL,
  active_model TEXT DEFAULT 'auto',
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (jid) REFERENCES users(jid)
);

CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  jid TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'command' CHECK (kind IN ('command', 'pty_prompt')),
  skill_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_payload TEXT,
  command_spec TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (jid) REFERENCES users(jid)
);

CREATE INDEX IF NOT EXISTS idx_pending_jid_exp
  ON pending_actions(jid, expires_at);

CREATE TABLE IF NOT EXISTS wa_auth_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  jid TEXT NOT NULL,
  skill_name TEXT,
  input_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'cancelled')),
  duration_ms INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_created
  ON audit_logs(created_at, jid);
`;

interface RawUserRow {
  jid: string;
  lid: string | null;
  name: string;
  role: string;
  created_at: number;
}

interface RawSessionRow {
  jid: string;
  active_cwd: string;
  active_model: string | null;
  updated_at: number;
}

interface RawPendingRow {
  id: string;
  jid: string;
  kind: string;
  skill_name: string;
  summary: string;
  detail_payload: string | null;
  command_spec: string;
  expires_at: number;
}

interface RawAuditRow {
  id: number;
  jid: string;
  skill_name: string | null;
  input_text: string;
  status: string;
  duration_ms: number | null;
  created_at: number;
}

function mapUser(row: RawUserRow): UserRecord {
  return {
    jid: row.jid,
    lid: row.lid,
    name: row.name,
    role: row.role as UserRole,
    createdAt: row.created_at,
  };
}

function mapSession(row: RawSessionRow): SessionRecord {
  return {
    jid: row.jid,
    activeCwd: row.active_cwd,
    activeModel: row.active_model ?? 'auto',
    updatedAt: row.updated_at,
  };
}

function mapPending(row: RawPendingRow): PendingActionRecord {
  return {
    id: row.id,
    jid: row.jid,
    kind: row.kind as PendingActionKind,
    skillName: row.skill_name,
    summary: row.summary,
    detailPayload: row.detail_payload,
    commandSpec: row.command_spec,
    expiresAt: row.expires_at,
  };
}

function mapAudit(row: RawAuditRow): AuditLogRecord {
  return {
    id: row.id,
    jid: row.jid,
    skillName: row.skill_name,
    inputText: row.input_text,
    status: row.status as AuditStatus,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
  };
}

export class SyneraDatabase {
  private readonly db: Database.Database;
  private readonly dbPath: string;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const resolvedDb = path.resolve(dbPath);
      const dir = path.dirname(resolvedDb);
      const fsRoot = path.parse(dir).root;
      if (dir !== fsRoot) {
        ensurePrivateDir(dir);
      }
      for (const candidate of [resolvedDb, `${resolvedDb}-wal`, `${resolvedDb}-shm`]) {
        try {
          const stat = fs.lstatSync(candidate);
          if (stat.isSymbolicLink()) {
            throw new Error(`Path database tidak boleh berupa symlink: ${candidate}`);
          }
          if (stat.isDirectory()) {
            throw new Error(`Path database tidak boleh berupa direktori: ${candidate}`);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw err;
          }
        }
      }
    }

    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('secure_delete = ON');
    this.db.exec(SCHEMA_SQL);

    if (dbPath !== ':memory:') {
      const resolvedDb = path.resolve(dbPath);
      chmodFileIfExists(resolvedDb, 0o600);
      chmodFileIfExists(`${resolvedDb}-wal`, 0o600);
      chmodFileIfExists(`${resolvedDb}-shm`, 0o600);
    }
  }

  getPath(): string {
    return this.dbPath;
  }

  getJournalMode(): string {
    return String(this.db.pragma('journal_mode', { simple: true }));
  }

  getForeignKeysEnabled(): boolean {
    return Number(this.db.pragma('foreign_keys', { simple: true })) === 1;
  }

  /**
   * Clears dangling interactive PTY prompts after a restart because in-memory
   * PTY processes do not survive process restarts.
   */
  runStartupRecovery(): { clearedPtyPrompts: number } {
    const info = this.db
      .prepare("DELETE FROM pending_actions WHERE kind = 'pty_prompt'")
      .run();
    return { clearedPtyPrompts: info.changes };
  }

  // ---- Users ----

  upsertUser(input: {
    jid: string;
    name: string;
    lid?: string | null;
    role?: UserRole;
    createdAt?: number;
  }): UserRecord {
    const now = input.createdAt ?? Date.now();
    const role: UserRole = input.role ?? 'admin';
    const lid = input.lid ?? null;

    this.db
      .prepare(
        `INSERT INTO users (jid, lid, name, role, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET
           name = excluded.name,
           lid = COALESCE(excluded.lid, users.lid),
           role = excluded.role`,
      )
      .run(input.jid, lid, input.name, role, now);

    const row = this.getUserByJid(input.jid);
    if (!row) {
      throw new Error('Gagal menyimpan data user admin.');
    }
    return row;
  }

  getUserByJid(jid: string): UserRecord | null {
    const row = this.db
      .prepare('SELECT jid, lid, name, role, created_at FROM users WHERE jid = ?')
      .get(jid) as RawUserRow | undefined;
    return row ? mapUser(row) : null;
  }

  getUserByLid(lid: string): UserRecord | null {
    const row = this.db
      .prepare('SELECT jid, lid, name, role, created_at FROM users WHERE lid = ?')
      .get(lid) as RawUserRow | undefined;
    return row ? mapUser(row) : null;
  }

  resolveAdminUser(senderId: string): UserRecord | null {
    const row = this.db
      .prepare(
        "SELECT jid, lid, name, role, created_at FROM users WHERE (jid = ? OR lid = ?) AND role = 'admin'",
      )
      .get(senderId, senderId) as RawUserRow | undefined;
    return row ? mapUser(row) : null;
  }

  linkUserLid(jid: string, lid: string): boolean {
    const info = this.db
      .prepare('UPDATE users SET lid = ? WHERE jid = ?')
      .run(lid, jid);
    return info.changes > 0;
  }

  listUsers(): UserRecord[] {
    const rows = this.db
      .prepare('SELECT jid, lid, name, role, created_at FROM users ORDER BY created_at ASC')
      .all() as RawUserRow[];
    return rows.map(mapUser);
  }

  // ---- Sessions ----

  getSession(jid: string): SessionRecord | null {
    const row = this.db
      .prepare('SELECT jid, active_cwd, active_model, updated_at FROM sessions WHERE jid = ?')
      .get(jid) as RawSessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  upsertSession(input: {
    jid: string;
    activeCwd: string;
    activeModel?: string;
    updatedAt?: number;
  }): SessionRecord {
    const now = input.updatedAt ?? Date.now();
    const model = input.activeModel ?? 'auto';
    this.db
      .prepare(
        `INSERT INTO sessions (jid, active_cwd, active_model, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET
           active_cwd = excluded.active_cwd,
           active_model = excluded.active_model,
           updated_at = excluded.updated_at`,
      )
      .run(input.jid, input.activeCwd, model, now);

    const row = this.getSession(input.jid);
    if (!row) {
      throw new Error('Gagal menyimpan session user.');
    }
    return row;
  }

  getOrCreateSession(jid: string, defaultCwd: string): SessionRecord {
    const existing = this.getSession(jid);
    if (existing) {
      return existing;
    }
    return this.upsertSession({ jid, activeCwd: defaultCwd });
  }

  // ---- Pending Actions ----

  createPendingAction(input: NewPendingAction): PendingActionRecord {
    const id = input.id ?? crypto.randomUUID();
    const commandSpec =
      typeof input.commandSpec === 'string'
        ? input.commandSpec
        : JSON.stringify(input.commandSpec);

    this.db
      .prepare(
        `INSERT INTO pending_actions
          (id, jid, kind, skill_name, summary, detail_payload, command_spec, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.jid,
        input.kind,
        input.skillName,
        input.summary,
        input.detailPayload ?? null,
        commandSpec,
        input.expiresAt,
      );

    return {
      id,
      jid: input.jid,
      kind: input.kind,
      skillName: input.skillName,
      summary: input.summary,
      detailPayload: input.detailPayload ?? null,
      commandSpec,
      expiresAt: input.expiresAt,
    };
  }

  getActivePendingAction(jid: string, now: number = Date.now()): PendingActionRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, jid, kind, skill_name, summary, detail_payload, command_spec, expires_at
         FROM pending_actions
         WHERE jid = ? AND expires_at > ?
         ORDER BY expires_at DESC
         LIMIT 1`,
      )
      .get(jid, now) as RawPendingRow | undefined;
    return row ? mapPending(row) : null;
  }

  deletePendingAction(id: string): boolean {
    const info = this.db.prepare('DELETE FROM pending_actions WHERE id = ?').run(id);
    return info.changes > 0;
  }

  deletePendingActionsForJid(jid: string): number {
    const info = this.db.prepare('DELETE FROM pending_actions WHERE jid = ?').run(jid);
    return info.changes;
  }

  pruneExpiredPendingActions(now: number = Date.now()): number {
    const info = this.db
      .prepare('DELETE FROM pending_actions WHERE expires_at <= ?')
      .run(now);
    return info.changes;
  }

  // ---- WA Auth State (BufferJSON) ----

  setAuthState(key: string, value: unknown, codec: JsonCodec = bufferJsonCodec): void {
    const serialized = serializeBufferJson(value, codec);
    this.db
      .prepare(
        `INSERT INTO wa_auth_state (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, serialized);
  }

  setAuthStateBatch(
    entries: Array<{ key: string; value: unknown | null | undefined }>,
    codec: JsonCodec = bufferJsonCodec,
  ): void {
    const upsertStmt = this.db.prepare(
      `INSERT INTO wa_auth_state (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    const deleteStmt = this.db.prepare('DELETE FROM wa_auth_state WHERE key = ?');

    const tx = this.db.transaction(
      (items: Array<{ key: string; value: unknown | null | undefined }>) => {
        for (const item of items) {
          if (item.value === null || item.value === undefined) {
            deleteStmt.run(item.key);
          } else {
            upsertStmt.run(item.key, serializeBufferJson(item.value, codec));
          }
        }
      },
    );

    tx.immediate(entries);
  }

  getAuthState<T = unknown>(key: string, codec: JsonCodec = bufferJsonCodec): T | null {
    const row = this.db
      .prepare('SELECT value FROM wa_auth_state WHERE key = ?')
      .get(key) as { value: string } | undefined;
    if (!row) {
      return null;
    }
    return deserializeBufferJson<T>(row.value, codec);
  }

  hasAuthState(key: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM wa_auth_state WHERE key = ?')
      .get(key) as { ok: number } | undefined;
    return Boolean(row);
  }

  deleteAuthState(key: string): boolean {
    const info = this.db.prepare('DELETE FROM wa_auth_state WHERE key = ?').run(key);
    return info.changes > 0;
  }

  deleteAuthStateByPrefix(prefix: string): number {
    const escaped = prefix.replace(/[\\%_]/g, '\\$&');
    const info = this.db
      .prepare("DELETE FROM wa_auth_state WHERE key LIKE ? ESCAPE '\\'")
      .run(`${escaped}%`);
    return info.changes;
  }

  clearAllAuthState(): number {
    const info = this.db.prepare('DELETE FROM wa_auth_state').run();
    if (info.changes > 0 && this.dbPath !== ':memory:') {
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore checkpoint contention if another handle holds a read lock
      }
    }
    return info.changes;
  }

  listAuthStateKeys(prefix?: string): string[] {
    if (!prefix) {
      const rows = this.db
        .prepare('SELECT key FROM wa_auth_state ORDER BY key ASC')
        .all() as Array<{ key: string }>;
      return rows.map((r) => r.key);
    }
    const escaped = prefix.replace(/[\\%_]/g, '\\$&');
    const rows = this.db
      .prepare("SELECT key FROM wa_auth_state WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC")
      .all(`${escaped}%`) as Array<{ key: string }>;
    return rows.map((r) => r.key);
  }

  // ---- Audit Logs ----

  insertAuditLog(input: NewAuditLog): AuditLogRecord {
    const createdAt = input.createdAt ?? Date.now();
    const skillName = input.skillName ?? null;
    const durationMs = input.durationMs ?? null;

    const info = this.db
      .prepare(
        `INSERT INTO audit_logs (jid, skill_name, input_text, status, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.jid, skillName, input.inputText, input.status, durationMs, createdAt);

    return {
      id: Number(info.lastInsertRowid),
      jid: input.jid,
      skillName,
      inputText: input.inputText,
      status: input.status,
      durationMs,
      createdAt,
    };
  }

  listRecentAuditLogs(limit = 10): AuditLogRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, jid, skill_name, input_text, status, duration_ms, created_at
         FROM audit_logs
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(safeLimit) as RawAuditRow[];
    return rows.map(mapAudit);
  }

  pruneAuditLogsOlderThan(cutoffMs: number): number {
    const info = this.db
      .prepare('DELETE FROM audit_logs WHERE created_at < ?')
      .run(cutoffMs);
    return info.changes;
  }

  // ---- Metadata / Stats ----

  getStats(now: number = Date.now()): DatabaseStats {
    const userCount = (
      this.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    ).count;
    const sessionCount = (
      this.db.prepare('SELECT COUNT(*) AS count FROM sessions').get() as { count: number }
    ).count;
    const activePendingCount = (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM pending_actions WHERE expires_at > ?')
        .get(now) as { count: number }
    ).count;
    const auditLogCount = (
      this.db.prepare('SELECT COUNT(*) AS count FROM audit_logs').get() as { count: number }
    ).count;
    const authStateKeyCount = (
      this.db.prepare('SELECT COUNT(*) AS count FROM wa_auth_state').get() as { count: number }
    ).count;

    return {
      userCount,
      sessionCount,
      activePendingCount,
      auditLogCount,
      authStateKeyCount,
    };
  }

  listIndexes(): string[] {
    const rows = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
      )
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
