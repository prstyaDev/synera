import fs from 'node:fs';
import { createInterface } from 'node:readline/promises';
import {
  SyneraDatabase,
  checkDependencies,
  ensurePrivateDir,
  normalizeLid,
  normalizePhoneToJid,
  resolveWorkspacePath,
  stripAnsi,
  type CoreConfig,
  type DependencyCheck,
  type SessionRecord,
  type UserRecord,
} from '@synera/core';

export interface InitOptions {
  config: CoreConfig;
  phone?: string;
  name?: string;
  lid?: string;
  interactive?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export interface InitResult {
  user: UserRecord;
  session: SessionRecord;
  defaultWorkspacePath: string;
  dbPath: string;
  dependencies: DependencyCheck[];
}

export async function runInit(options: InitOptions): Promise<InitResult> {
  const { config } = options;
  const out = options.output ?? process.stdout;
  const input = options.input ?? process.stdin;
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);

  let phone = options.phone?.trim() || process.env.SYNERA_ADMIN_PHONE?.trim() || '';
  let name = options.name?.trim() || process.env.SYNERA_ADMIN_NAME?.trim() || '';
  const rawLid = options.lid?.trim() || '';

  if ((!phone || !name) && interactive) {
    const rl = createInterface({ input, output: out });
    try {
      out.write('Halo! Yuk setup awal SYNERA (mode admin-only v0.1).\n\n');
      if (!phone) {
        phone = (await rl.question('Nomor WhatsApp admin (contoh 081234567890 / 62812...): ')).trim();
      }
      if (!name) {
        const answer = (await rl.question('Nama panggilan admin [Owner]: ')).trim();
        name = answer || 'Owner';
      }
    } finally {
      rl.close();
    }
  }

  if (!phone) {
    throw new Error(
      'Nomor WhatsApp admin wajib diisi. Jalankan `synera init --phone 62812xxxx --name Nama` atau isi SYNERA_ADMIN_PHONE.',
    );
  }
  name = stripAnsi(name.replaceAll('\0', '')).replace(/\s+/g, ' ').trim().slice(0, 64) || 'Owner';

  const jid = normalizePhoneToJid(phone, config.countryCode);
  const lid = rawLid ? normalizeLid(rawLid) : null;

  // Validate default workspace stays inside workspacesDir before creating it
  fs.mkdirSync(config.workspacesDir, { recursive: true, mode: 0o755 });
  const defaultWorkspacePath = resolveWorkspacePath(
    config.workspacesDir,
    config.defaultWorkspace,
    { mustExist: false },
  );
  fs.mkdirSync(defaultWorkspacePath, { recursive: true, mode: 0o755 });
  ensurePrivateDir(config.tmpDir);

  const realDefaultWorkspace = fs.realpathSync(defaultWorkspacePath);
  const db = new SyneraDatabase(config.dbPath);
  try {
    const user = db.upsertUser({
      jid,
      lid,
      name,
      role: 'admin',
    });
    const session = db.getOrCreateSession(user.jid, realDefaultWorkspace);
    const dependencies = checkDependencies(config.agentBin);

    return {
      user,
      session,
      defaultWorkspacePath: realDefaultWorkspace,
      dbPath: db.getPath(),
      dependencies,
    };
  } finally {
    db.close();
  }
}

export function formatInitReport(result: InitResult): string {
  const lines: string[] = [
    '',
    `Beres! SYNERA udah siap buat ${result.user.name}.`,
    `• Admin JID   : ${result.user.jid}`,
  ];
  if (result.user.lid) {
    lines.push(`• Admin LID   : ${result.user.lid}`);
  }
  lines.push(`• Database    : ${result.dbPath} (WAL aktif)`);
  lines.push(`• Workspace   : ${result.defaultWorkspacePath}`);
  lines.push('');
  lines.push('Cek dependensi:');

  for (const dep of result.dependencies) {
    const badge = dep.found ? '[OK]' : dep.required ? '[KURANG]' : '[OPSIONAL]';
    const detail = dep.found ? (dep.version ?? 'terpasang') : (dep.hint ?? 'belum terpasang');
    lines.push(`  ${badge.padEnd(10)} ${dep.name} — ${detail}`);
  }

  lines.push('');
  lines.push('Lanjut uji coba lokal: `synera sim` atau hubungkan WhatsApp dengan `synera start` (atau `synera start --pair-phone <nomor-bot>`).');
  return lines.join('\n');
}
