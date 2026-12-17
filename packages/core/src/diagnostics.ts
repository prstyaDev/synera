import { execFileSync } from 'node:child_process';
import { buildSafeEnv } from './agent/agent-runner.js';
import type { DependencyCheck } from './types.js';
import { stripAnsi } from './utils/ansi.js';

function sanitizeVersionLine(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const clean = stripAnsi(raw.replaceAll('\0', '')).trim();
  return clean.length > 0 ? clean.slice(0, 120) : undefined;
}

function probeCommand(command: string, versionArgs: string[] = ['--version']): {
  found: boolean;
  version?: string;
} {
  if (!command || command.includes('\0')) {
    return { found: false };
  }
  try {
    const out = execFileSync(command, versionArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
      env: buildSafeEnv(process.env),
    });
    const firstLine = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return { found: true, version: sanitizeVersionLine(firstLine) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { found: false };
    }
    // Some binaries print version to stderr or exit non-zero on --version while still existing
    const stderr = String((err as { stderr?: unknown }).stderr ?? '');
    const stdout = String((err as { stdout?: unknown }).stdout ?? '');
    const combined = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (typeof (err as { status?: unknown }).status === 'number') {
      return { found: true, version: sanitizeVersionLine(combined) };
    }
    return { found: false };
  }
}

export function checkDependencies(agentBin: string): DependencyCheck[] {
  const specs: Array<{
    name: string;
    command: string;
    args: string[];
    required: boolean;
    hint: string;
  }> = [
    {
      name: 'Node.js',
      command: 'node',
      args: ['-v'],
      required: true,
      hint: 'Install Node.js 20+ atau 22+ LTS.',
    },
    {
      name: 'Git',
      command: 'git',
      args: ['--version'],
      required: true,
      hint: 'Install via `sudo apt install git`.',
    },
    {
      name: `Agent CLI (${agentBin})`,
      command: agentBin,
      args: ['--version'],
      required: false,
      hint: 'Install Antigravity CLI atau atur SYNERA_AGENT_BIN (untuk uji lokal bisa pakai `node`).',
    },
    {
      name: 'cloudflared',
      command: 'cloudflared',
      args: ['--version'],
      required: false,
      hint: 'Dibutuhkan di Minggu 3 untuk skill `live-preview`.',
    },
    {
      name: 'pnpm',
      command: 'pnpm',
      args: ['--version'],
      required: false,
      hint: 'Opsional; direkomendasikan di VPS Debian (`npm i -g pnpm`).',
    },
  ];

  return specs.map((spec) => {
    const probe = probeCommand(spec.command, spec.args);
    return {
      name: spec.name,
      command: spec.command,
      required: spec.required,
      found: probe.found,
      version: probe.version,
      hint: probe.found ? undefined : spec.hint,
    };
  });
}
