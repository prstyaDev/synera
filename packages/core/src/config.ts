import path from 'node:path';
import { z } from 'zod';
import type { CoreConfig } from './types.js';
import { splitArgs } from './utils/args.js';

const noNullString = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes('\0'), 'Nilai konfigurasi tidak boleh mengandung null byte.');

const envSchema = z.object({
  SYNERA_DB_PATH: noNullString.default('./data/synera.db'),
  SYNERA_WORKSPACES_DIR: noNullString.default('/home/synera/workspaces'),
  SYNERA_DEFAULT_WORKSPACE: noNullString.default('default'),
  SYNERA_TMP_DIR: noNullString.default('/tmp/synera'),
  SYNERA_AGENT_BIN: noNullString.default('antigravity'),
  SYNERA_AGENT_ARGS: z
    .string()
    .refine((value) => !value.includes('\0'), 'SYNERA_AGENT_ARGS tidak boleh mengandung null byte.')
    .default(''),
  SYNERA_IDLE_PROMPT_MS: z.coerce.number().int().min(50).max(600_000).default(20_000),
  SYNERA_DEFAULT_TIMEOUT_MS: z.coerce.number().int().min(500).max(3_600_000).default(300_000),
  SYNERA_PENDING_TTL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(600_000),
  SYNERA_COUNTRY_CODE: z
    .string()
    .trim()
    .regex(/^\d{1,4}$/)
    .default('62'),
  SYNERA_WA_PAIR_PHONE: noNullString.optional(),
  SYNERA_ALLOW_SELF_CHAT: z
    .enum(['true', 'false', '1', '0'])
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
  SYNERA_WA_LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('silent'),
  SYNERA_CLEANUP_INTERVAL_MS: z.coerce.number().int().min(10_000).max(86_400_000).default(900_000),
  SYNERA_TMP_MAX_AGE_MS: z.coerce.number().int().min(10_000).max(86_400_000).default(900_000),
  SYNERA_AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
});

export function resolveConfig(
  env: Record<string, string | undefined> = process.env,
  baseDir: string = process.cwd(),
): CoreConfig {
  const cleanedEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    cleanedEnv[key] = value === '' ? undefined : value;
  }

  const parsed = envSchema.parse(cleanedEnv);
  const dbPath =
    parsed.SYNERA_DB_PATH === ':memory:'
      ? ':memory:'
      : path.resolve(baseDir, parsed.SYNERA_DB_PATH);

  return {
    dbPath,
    workspacesDir: path.resolve(baseDir, parsed.SYNERA_WORKSPACES_DIR),
    defaultWorkspace: parsed.SYNERA_DEFAULT_WORKSPACE,
    tmpDir: path.resolve(baseDir, parsed.SYNERA_TMP_DIR),
    agentBin: parsed.SYNERA_AGENT_BIN,
    agentArgs: splitArgs(parsed.SYNERA_AGENT_ARGS),
    idlePromptMs: parsed.SYNERA_IDLE_PROMPT_MS,
    defaultTimeoutMs: parsed.SYNERA_DEFAULT_TIMEOUT_MS,
    pendingTtlMs: parsed.SYNERA_PENDING_TTL_MS,
    countryCode: parsed.SYNERA_COUNTRY_CODE,
    waPairPhone: parsed.SYNERA_WA_PAIR_PHONE,
    allowSelfChat: parsed.SYNERA_ALLOW_SELF_CHAT,
    waLogLevel: parsed.SYNERA_WA_LOG_LEVEL,
    cleanupIntervalMs: parsed.SYNERA_CLEANUP_INTERVAL_MS,
    tmpMaxAgeMs: parsed.SYNERA_TMP_MAX_AGE_MS,
    auditRetentionDays: parsed.SYNERA_AUDIT_RETENTION_DAYS,
  };
}
