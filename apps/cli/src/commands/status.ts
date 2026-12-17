import fs from 'node:fs';
import {
  SyneraDatabase,
  checkDependencies,
  stripAnsi,
  type CoreConfig,
} from '@synera/core';
import { isAuthRegistered } from '@synera/gateway-whatsapp';

export function runStatusReport(config: CoreConfig): string {
  const dbExists = config.dbPath === ':memory:' || fs.existsSync(config.dbPath);
  const lines: string[] = [
    'Status SYNERA (v0.1.0-alpha)',
    `• Database   : ${config.dbPath} (${dbExists ? 'ada' : 'belum dibuat'})`,
    `• Workspaces : ${config.workspacesDir}`,
    `• Agent CLI  : ${config.agentBin}`,
  ];

  if (!dbExists) {
    lines.push('');
    lines.push('Database belum diinisialisasi. Jalankan `synera init` dulu ya!');
    return lines.join('\n');
  }

  const db = new SyneraDatabase(config.dbPath);
  try {
    const stats = db.getStats();
    const users = db.listUsers();
    const recent = db.listRecentAuditLogs(3);

    const waRegistered = isAuthRegistered(db);
    lines.push(`• Mode SQLite: ${db.getJournalMode().toUpperCase()} · FK ${db.getForeignKeysEnabled() ? 'ON' : 'OFF'}`);
    lines.push(
      `• Admin      : ${stats.userCount} (${users.map((u) => `${stripAnsi(u.name)} <${u.jid}>`).join(', ') || 'kosong'})`,
    );
    lines.push(`• Sesi aktif : ${stats.sessionCount}`);
    lines.push(`• Pending    : ${stats.activePendingCount} aksi menunggu konfirmasi`);
    lines.push(
      `• WA Session : ${waRegistered ? 'tersimpan (siap sambung)' : 'belum dipairing'} (${stats.authStateKeyCount} entri)`,
    );
    lines.push(`• Audit log  : ${stats.auditLogCount} total eksekusi`);

    if (recent.length > 0) {
      lines.push('');
      lines.push('Eksekusi terakhir:');
      for (const log of recent) {
        const dur = log.durationMs !== null ? `${Math.round(log.durationMs)}ms` : '-';
        const preview = stripAnsi(log.inputText).replace(/\s+/g, ' ').slice(0, 50);
        lines.push(`  • [${log.status}] (${dur}) ${preview}`);
      }
    }

    lines.push('');
    lines.push('Dependensi:');
    for (const dep of checkDependencies(config.agentBin)) {
      const badge = dep.found ? '[OK]' : dep.required ? '[KURANG]' : '[OPSIONAL]';
      lines.push(`  ${badge.padEnd(10)} ${dep.name}${dep.version ? ` (${dep.version})` : ''}`);
    }
  } finally {
    db.close();
  }

  return lines.join('\n');
}
