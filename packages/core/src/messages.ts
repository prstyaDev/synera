import type { ActiveTaskInfo, DatabaseStats } from './types.js';

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) {
    return `${sec} dtk`;
  }
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${min} mnt` : `${min} mnt ${rem} dtk`;
}

export const messages = {
  helpText(): string {
    return [
      'Halo! Ini daftar perintah cepat SYNERA:',
      '• `/use <folder>` — pindah proyek aktif',
      '• `/use` — lihat daftar folder proyek',
      '• `/status` — cek kondisi SYNERA & proyek aktif',
      '• `/tasks` — lihat tugas yang lagi jalan/antre',
      '• `/cancel` — stop proses yang lagi jalan',
      '• `/help` — tampilkan panduan ini lagi',
      'Sisanya tinggal chat santai aja soal hal yang mau dikerjain di proyek aktif!',
    ].join('\n');
  },

  switchedWorkspace(label: string): string {
    return `Siap, udah pindah ke *${label}*! Mau ngoprek apa nih di sini?`;
  },

  workspaceList(names: string[], activeLabel: string): string {
    if (names.length === 0) {
      return `Belum ada folder proyek di workspaces. Proyek aktif sekarang: *${activeLabel}*.`;
    }
    const items = names
      .slice(0, 10)
      .map((name) => (name === activeLabel ? `• *${name}* (aktif)` : `• ${name}`));
    const extra = names.length > 10 ? `\n…dan ${names.length - 10} folder lainnya.` : '';
    return [
      `Proyek aktif sekarang: *${activeLabel}*`,
      'Folder yang tersedia:',
      ...items,
      `Ketik \`/use <nama>\` buat pindah ya.${extra}`,
    ].join('\n');
  },

  workspaceError(reason: string): string {
    return `Waduh, gagal pindah folder: ${reason}`;
  },

  statusText(params: {
    userName: string;
    activeLabel: string;
    runningTask?: ActiveTaskInfo;
    queuedCount: number;
    hasPending: boolean;
    stats: DatabaseStats;
  }): string {
    const taskLine = params.runningTask
      ? `Lagi ngerjain: "${params.runningTask.promptPreview}" (${formatDuration(Date.now() - params.runningTask.startedAt)}${params.runningTask.awaitingPrompt ? ', nunggu konfirmasi' : ''})`
      : 'Lagi santai, belum ada tugas berjalan.';
    return [
      `Hai ${params.userName}, SYNERA aman & siap bantu!`,
      `• Proyek aktif: *${params.activeLabel}*`,
      `• Status: ${taskLine}`,
      `• Antrean: ${params.queuedCount} tugas`,
      `• Konfirmasi pending: ${params.hasPending ? 'ada (balas 1/2/3)' : 'nggak ada'}`,
      `• Riwayat tercatat: ${params.stats.auditLogCount} eksekusi`,
    ].join('\n');
  },

  tasksText(running: ActiveTaskInfo | undefined, queuedCount: number): string {
    if (!running && queuedCount === 0) {
      return 'Lagi kosong nih, nggak ada tugas yang jalan atau antre.';
    }
    const lines: string[] = [];
    if (running) {
      const state = running.awaitingPrompt ? 'nunggu jawabanmu (1/2/3)' : 'lagi jalan';
      lines.push(
        `• Aktif: "${running.promptPreview}" — ${state} (${formatDuration(Date.now() - running.startedAt)})`,
      );
    }
    if (queuedCount > 0) {
      lines.push(`• Antre di belakangnya: ${queuedCount} tugas`);
    }
    lines.push('Kalau mau stop yang aktif, tinggal kirim `/cancel` ya.');
    return lines.join('\n');
  },

  queuedNotice(position: number): string {
    return `Oke, masuk antrean ke-${position + 1} dulu ya—aku kelarin tugas sebelumnya dulu biar nggak bentrok.`;
  },

  cancelledText(hadActive: boolean): string {
    return hadActive
      ? 'Sip, proses yang lagi jalan udah aku stop.'
      : 'Nggak ada proses yang lagi jalan kok, santai aja.';
  },

  promptDetectedText(promptLine: string): string {
    return [
      'Eh, CLI-nya berhenti sebentar dan minta konfirmasi:',
      `> ${promptLine}`,
      'Balas *1* buat lanjut (yes) · *2* lihat konteks lengkap · *3* batalin',
    ].join('\n');
  },

  promptAcceptedText(): string {
    return 'Sip, udah aku jawab lanjut. Tunggu bentar ya!';
  },

  promptCancelledText(): string {
    return 'Oke, udah dibatalin dan prosesnya aku stop ya.';
  },

  promptAlreadyGoneText(): string {
    return 'Prosesnya udah keburu selesai sebelum jawabannya masuk nih.';
  },

  promptDetailEmptyText(): string {
    return 'Belum ada konteks log tambahan. Masih mau lanjut? Balas *1* atau *3* ya.';
  },

  promptDetailHeader(): string {
    return 'Ini konteks output terakhirnya. Masih nunggu jawabanmu ya: balas *1* lanjut atau *3* batal.';
  },

  pendingExpiredText(): string {
    return 'Konfirmasi tadi udah lewat batas waktu, jadi prosesnya aku hentikan otomatis ya biar aman.';
  },

  commandConfirmNotReadyText(): string {
    return 'Aksi konfirmasi perintah ini belum terpasang executor-nya di versi ini (hadir di Minggu 3). Balas *3* buat batal ya.';
  },

  agentDoneEmptyText(durationMs: number): string {
    return `Beres dalam ${formatDuration(durationMs)}! Nggak ada output tambahan dari CLI.`;
  },

  agentDoneHeader(durationMs: number, truncated: boolean): string {
    return truncated
      ? `Beres (${formatDuration(durationMs)}) — output sempat dipotong karena kepanjangan.`
      : `Beres dalam ${formatDuration(durationMs)}!`;
  },

  agentFailedHeader(exitCode: number | null, durationMs: number): string {
    const code = exitCode === null ? '?' : String(exitCode);
    return `Hmm, gagal jalan (exit code ${code}, ${formatDuration(durationMs)}). Cek detailnya ya:`;
  },

  agentTimeoutText(timeoutMs: number): string {
    return `Waduh, prosesnya kelewat lama (>${formatDuration(timeoutMs)}), jadi aku hentikan biar VPS nggak berat.`;
  },

  agentMissingBinaryText(bin: string): string {
    return `Aku nggak nemu perintah \`${bin}\` di server ini. Coba cek instalasinya atau atur \`SYNERA_AGENT_BIN\` ya.`;
  },

  agentSpawnErrorText(detail: string): string {
    return `Gagal ngejalanin agent CLI: ${detail}`;
  },
};
