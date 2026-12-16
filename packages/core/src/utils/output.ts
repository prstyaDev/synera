import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OutgoingPayload } from '../types.js';
import { stripAnsi } from './ansi.js';
import { ensurePrivateDir } from './fs-safe.js';

export const DEFAULT_MAX_INLINE_LINES = 14; // < 15 baris dikirim langsung

export interface AdaptiveOutputOptions {
  tmpDir: string;
  maxInlineLines?: number;
  filePrefix?: string;
  fileExt?: string;
  header?: string;
  emptyText?: string;
  caption?: string;
}

function summarizeLines(lines: string[], header?: string): string {
  const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0);
  const lastTwo = nonEmpty.slice(-2).map((line) => truncateLine(line, 110));
  const summaryLines: string[] = [];

  if (header) {
    summaryLines.push(truncateLine(header, 140));
  } else {
    summaryLines.push(`Output-nya lumayan panjang (${lines.length} baris), udah aku lampirin lengkapnya ya.`);
  }

  if (lastTwo[0]) {
    summaryLines.push(`• ${lastTwo[0]}`);
  }
  if (lastTwo[1]) {
    summaryLines.push(`• ${lastTwo[1]}`);
  }

  return summaryLines.slice(0, 3).join('\n');
}

function truncateLine(line: string, maxLen: number): string {
  if (line.length <= maxLen) {
    return line;
  }
  return `${line.slice(0, maxLen - 1)}…`;
}

export function formatAdaptiveOutput(
  recipientJid: string,
  rawText: string,
  options: AdaptiveOutputOptions,
): OutgoingPayload {
  const clean = stripAnsi(rawText).trim();
  const maxInlineLines = options.maxInlineLines ?? DEFAULT_MAX_INLINE_LINES;

  if (!clean) {
    return {
      recipientJid,
      text: options.emptyText ?? 'Beres! Tidak ada output tambahan dari perintah barusan.',
    };
  }

  const lines = clean.split('\n');
  if (lines.length <= maxInlineLines) {
    const body = options.header ? `${options.header}\n${clean}` : clean;
    const bodyLines = body.split('\n');
    if (bodyLines.length <= maxInlineLines) {
      return { recipientJid, text: body };
    }
  }

  const safeTmpDir = ensurePrivateDir(options.tmpDir);
  const prefix = (options.filePrefix ?? 'output').replace(/[^a-zA-Z0-9_-]/g, '') || 'output';
  const ext = (options.fileExt ?? 'txt').replace(/[^a-zA-Z0-9]/g, '') || 'txt';
  const suffix = crypto.randomBytes(6).toString('hex');
  const fileName = `synera-${prefix}-${Date.now()}-${suffix}.${ext}`;
  const filePath = path.join(safeTmpDir, fileName);

  fs.writeFileSync(filePath, `${clean}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });

  return {
    recipientJid,
    text: summarizeLines(lines, options.header),
    attachment: {
      filePath,
      fileName: `${prefix}.${ext}`,
      caption: options.caption ?? `Detail lengkap (${lines.length} baris)`,
    },
  };
}
