import fs from 'node:fs';
import path from 'node:path';
import type { SyneraDatabase } from './storage/database.js';
import type { MaintenanceReport } from './types.js';
import { ensurePrivateDir } from './utils/fs-safe.js';

export interface MaintenanceOptions {
  db: SyneraDatabase;
  tmpDir: string;
  tmpMaxAgeMs: number;
  auditRetentionDays: number;
  now?: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Cleans stale SYNERA temporary attachment files, expired pending confirmations,
 * and old audit logs to keep the 20 GB VPS disk tidy.
 */
export function runMaintenanceOnce(options: MaintenanceOptions): MaintenanceReport {
  const now = options.now ?? Date.now();
  const prunedPending = options.db.pruneExpiredPendingActions(now);
  const cutoffMs = now - options.auditRetentionDays * MS_PER_DAY;
  const prunedAuditLogs = options.db.pruneAuditLogsOlderThan(cutoffMs);
  const removedTempFiles = cleanStaleTempFiles(options.tmpDir, options.tmpMaxAgeMs, now);

  return {
    prunedPending,
    prunedAuditLogs,
    removedTempFiles,
  };
}

export function cleanStaleTempFiles(
  tmpDir: string,
  maxAgeMs: number,
  now: number = Date.now(),
): number {
  const resolved = path.resolve(tmpDir);
  try {
    fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw err;
  }

  const safeDir = ensurePrivateDir(resolved);
  const entries = fs.readdirSync(safeDir);
  let removed = 0;

  for (const name of entries) {
    if (!name.startsWith('synera-')) {
      continue;
    }
    const fullPath = path.join(safeDir, name);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      if (now - stat.mtimeMs >= maxAgeMs) {
        fs.unlinkSync(fullPath);
        removed += 1;
      }
    } catch {
      // Ignore files removed concurrently
    }
  }

  return removed;
}

export interface MaintenanceSchedulerOptions {
  db: SyneraDatabase;
  tmpDir: string;
  intervalMs: number;
  tmpMaxAgeMs: number;
  auditRetentionDays: number;
  onReport?: (report: MaintenanceReport) => void;
  onError?: (err: unknown) => void;
}

export class MaintenanceScheduler {
  private readonly options: MaintenanceSchedulerOptions;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: MaintenanceSchedulerOptions) {
    this.options = options;
  }

  start(): MaintenanceReport | null {
    if (this.timer) {
      return null;
    }
    const initial = this.tick();
    this.timer = setInterval(() => {
      this.tick();
    }, this.options.intervalMs);
    this.timer.unref?.();
    return initial;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private tick(): MaintenanceReport | null {
    try {
      const report = runMaintenanceOnce({
        db: this.options.db,
        tmpDir: this.options.tmpDir,
        tmpMaxAgeMs: this.options.tmpMaxAgeMs,
        auditRetentionDays: this.options.auditRetentionDays,
      });
      this.options.onReport?.(report);
      return report;
    } catch (err) {
      this.options.onError?.(err);
      return null;
    }
  }
}
