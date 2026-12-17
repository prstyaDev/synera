import fs from 'node:fs';
import path from 'node:path';
import * as pty from 'node-pty';
import type {
  AgentExecutionRequest,
  AgentPromptEvent,
  AgentPromptHandle,
  AgentRunResult,
  AgentRunStatus,
} from '../types.js';
import { detectInteractivePrompt, stripAnsi } from '../utils/ansi.js';

export type PtySpawner = (
  file: string,
  args: string[],
  options: pty.IPtyForkOptions,
) => pty.IPty;

export interface AgentRunnerOptions {
  bin: string;
  defaultArgs?: string[];
  idlePromptMs?: number;
  defaultTimeoutMs?: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
  cols?: number;
  rows?: number;
  env?: Record<string, string | undefined>;
  buildArgs?: (request: AgentExecutionRequest, defaultArgs: string[]) => string[];
  spawner?: PtySpawner;
}

export interface AgentRunHooks {
  onSpawn?: (pid: number) => void;
  onData?: (chunk: string) => void;
  onPrompt?: (event: AgentPromptEvent, handle: AgentPromptHandle) => void;
}

export interface ActiveAgentRun {
  pid: number;
  cwd: string;
  startedAt: number;
  awaitingPrompt: boolean;
  cancel: () => Promise<void>;
}

const DEFAULT_IDLE_PROMPT_MS = 20_000;
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_KILL_GRACE_MS = 1_500;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MiB

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutable(bin: string, pathEnv: string | undefined): string | null {
  if (bin.includes(path.sep) || bin.includes('/')) {
    const resolved = path.resolve(bin);
    return isExecutableFile(resolved) ? resolved : null;
  }
  const dirs = (pathEnv ?? '').split(path.delimiter).filter((d) => d.length > 0);
  for (const dir of dirs) {
    const candidate = path.join(dir, bin);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sendSignalSafe(targetPid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(targetPid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the target exists but we cannot signal it; treat as alive for probe
    if (code === 'EPERM') {
      return true;
    }
    return false;
  }
}

function isProcessGroupAlive(pid: number, leaderExited: boolean): boolean {
  if (pid <= 1) {
    return false;
  }
  const groupResponds = sendSignalSafe(-pid, 0);
  if (!groupResponds) {
    return !leaderExited && sendSignalSafe(pid, 0);
  }
  // If the leader exited on Linux, a zombie leader can still respond to -pid briefly
  // unless grandchildren remain alive. Still wait out grace until SIGKILL clears it.
  if (leaderExited) {
    // Try probing -pid: if leader is reaped, only surviving children respond
    return groupResponds;
  }
  return true;
}

/**
 * Terminates a PTY process and its entire POSIX process group (`-pid`)
 * with SIGTERM followed by SIGKILL escalation so child servers/tunnels never linger.
 */
export async function killProcessGroup(
  pid: number,
  graceMs: number = DEFAULT_KILL_GRACE_MS,
  options?: { isLeaderExited?: () => boolean },
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) {
    return;
  }

  const isLeaderExited = options?.isLeaderExited ?? (() => false);

  // Send SIGTERM to the entire process group first; fall back to direct PID if needed
  const signaledGroup = sendSignalSafe(-pid, 'SIGTERM');
  if (!signaledGroup && !isLeaderExited()) {
    sendSignalSafe(pid, 'SIGTERM');
  }

  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid, isLeaderExited())) {
      return;
    }
    await sleep(40);
  }

  // Escalate to SIGKILL on the process group (and leader if still alive)
  sendSignalSafe(-pid, 'SIGKILL');
  if (!isLeaderExited()) {
    sendSignalSafe(pid, 'SIGKILL');
  }
}

function defaultBuildArgs(request: AgentExecutionRequest, defaultArgs: string[]): string[] {
  const prompt = request.skill
    ? `${request.skill.instructions.trim()}\n\n${request.prompt}`
    : request.prompt;
  return [...defaultArgs, prompt];
}

const DEFAULT_ENV_DENY_PREFIXES = ['SYNERA_'];
const DEFAULT_ENV_DENY_KEYS = new Set([
  'APP_URL',
  'DATABASE_URL',
  'SESSION_SECRET',
  'JWT_SECRET',
  'STRIPE_SECRET_KEY',
  'OAUTH_CLIENT_SECRET',
]);

export function buildSafeEnv(
  base: Record<string, string | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string') {
      continue;
    }
    if (DEFAULT_ENV_DENY_KEYS.has(key)) {
      continue;
    }
    if (DEFAULT_ENV_DENY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      continue;
    }
    result[key] = value;
  }
  result.TERM = result.TERM || 'xterm-256color';
  return result;
}

function appendBounded(
  current: string,
  chunk: string,
  maxBytes: number,
): { next: string; truncated: boolean } {
  const combined = current + chunk;
  if (Buffer.byteLength(combined, 'utf8') <= maxBytes) {
    return { next: combined, truncated: false };
  }
  // Keep the most recent tail so error summaries and prompts remain intact
  const sliceLen = Math.max(1024, Math.floor(maxBytes * 0.75));
  const tail = Buffer.from(combined, 'utf8').subarray(-sliceLen).toString('utf8');
  return { next: tail, truncated: true };
}

/**
 * Wrapper around `node-pty` for running Antigravity CLI (or any configured CLI)
 * with process-group cancellation, timeout, ANSI-safe interactive prompt detection,
 * and bounded output retention. Never invokes a shell directly.
 */
export class AgentRunner {
  private readonly bin: string;
  private readonly defaultArgs: string[];
  private readonly idlePromptMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly maxOutputBytes: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly buildArgsFn: (
    request: AgentExecutionRequest,
    defaultArgs: string[],
  ) => string[];
  private readonly spawner: PtySpawner;
  private readonly activeRuns = new Map<number, ActiveAgentRun>();

  constructor(options: AgentRunnerOptions) {
    if (!options.bin || options.bin.includes('\0')) {
      throw new Error('Path binary agent tidak valid.');
    }
    this.bin = options.bin;
    this.defaultArgs = options.defaultArgs ?? [];
    this.idlePromptMs = options.idlePromptMs ?? DEFAULT_IDLE_PROMPT_MS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.cols = options.cols ?? 120;
    this.rows = options.rows ?? 36;
    this.baseEnv = options.env ?? process.env;
    this.buildArgsFn = options.buildArgs ?? defaultBuildArgs;
    this.spawner = options.spawner ?? pty.spawn;
  }

  getBinary(): string {
    return this.bin;
  }

  listActive(): ActiveAgentRun[] {
    return Array.from(this.activeRuns.values());
  }

  async shutdownAll(): Promise<void> {
    const runs = Array.from(this.activeRuns.values());
    await Promise.allSettled(runs.map((run) => run.cancel()));
  }

  async run(
    request: AgentExecutionRequest,
    hooks: AgentRunHooks = {},
  ): Promise<AgentRunResult> {
    const startedAt = Date.now();

    if (request.signal.aborted) {
      return {
        status: 'cancelled',
        exitCode: null,
        signal: null,
        output: '',
        truncated: false,
        durationMs: 0,
      };
    }

    if (request.prompt.includes('\0')) {
      return {
        status: 'spawn_error',
        exitCode: null,
        signal: null,
        output: '',
        truncated: false,
        durationMs: Date.now() - startedAt,
        errorMessage: 'Prompt tidak boleh mengandung null byte.',
      };
    }

    if (!fs.existsSync(request.cwd) || !fs.statSync(request.cwd).isDirectory()) {
      return {
        status: 'spawn_error',
        exitCode: null,
        signal: null,
        output: '',
        truncated: false,
        durationMs: Date.now() - startedAt,
        errorMessage: `Direktori kerja tidak ditemukan: ${request.cwd}`,
      };
    }

    const args = this.buildArgsFn(request, this.defaultArgs);
    const timeoutMs = request.timeoutMs ?? request.skill?.timeoutMs ?? this.defaultTimeoutMs;
    const idlePromptMs = request.idlePromptMs ?? this.idlePromptMs;

    const safeEnv = buildSafeEnv(this.baseEnv);
    let executable = this.bin;
    if (this.spawner === pty.spawn) {
      const resolved = resolveExecutable(this.bin, safeEnv.PATH);
      if (!resolved) {
        return {
          status: 'spawn_error',
          exitCode: null,
          signal: null,
          output: '',
          truncated: false,
          durationMs: Date.now() - startedAt,
          errorMessage: `ENOENT: File not found: ${this.bin}`,
        };
      }
      executable = resolved;
    }

    let proc: pty.IPty;
    try {
      proc = this.spawner(executable, args, {
        name: 'xterm-256color',
        cols: this.cols,
        rows: this.rows,
        cwd: request.cwd,
        env: safeEnv,
      });
    } catch (err) {
      return {
        status: 'spawn_error',
        exitCode: null,
        signal: null,
        output: '',
        truncated: false,
        durationMs: Date.now() - startedAt,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    const pid = proc.pid;
    hooks.onSpawn?.(pid);

    return new Promise<AgentRunResult>((resolve) => {
      let rawOutput = '';
      let recentRaw = '';
      let truncated = false;
      let exited = false;
      let settled = false;
      let awaitingPrompt = false;
      let terminationReason: 'cancelled' | 'timeout' | null = null;
      let killPromise: Promise<void> | null = null;
      let idleTimer: NodeJS.Timeout | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;

      const clearTimers = (): void => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
      };

      const terminate = async (reason: 'cancelled' | 'timeout'): Promise<void> => {
        if (!terminationReason) {
          terminationReason = reason;
        }
        clearTimers();
        if (!killPromise) {
          killPromise = killProcessGroup(pid, this.killGraceMs, {
            isLeaderExited: () => exited,
          });
        }
        await killPromise;
      };

      const activeEntry: ActiveAgentRun = {
        pid,
        cwd: request.cwd,
        startedAt,
        awaitingPrompt: false,
        cancel: () => terminate('cancelled'),
      };
      this.activeRuns.set(pid, activeEntry);

      const promptHandle: AgentPromptHandle = {
        respond: (input: string) => {
          if (exited || settled) {
            return;
          }
          awaitingPrompt = false;
          activeEntry.awaitingPrompt = false;
          recentRaw = '';
          try {
            proc.write(input);
          } catch {
            return;
          }
          armTimeout();
          armIdleTimer();
        },
        cancel: () => terminate('cancelled'),
        isAlive: () => !exited && !settled,
      };

      const armIdleTimer = (): void => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (exited || settled || awaitingPrompt || !hooks.onPrompt) {
          return;
        }
        idleTimer = setTimeout(() => {
          if (exited || settled || awaitingPrompt) {
            return;
          }
          const cleanTail = stripAnsi(recentRaw);
          const promptLine = detectInteractivePrompt(cleanTail);
          if (!promptLine) {
            return;
          }
          awaitingPrompt = true;
          activeEntry.awaitingPrompt = true;
          // Pause execution timeout while waiting for human confirmation (TTL managed by caller)
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          hooks.onPrompt?.(
            {
              pid,
              promptLine,
              cleanOutput: stripAnsi(rawOutput),
            },
            promptHandle,
          );
        }, idlePromptMs);
        idleTimer.unref?.();
      };

      const armTimeout = (): void => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (exited || settled || timeoutMs <= 0) {
          return;
        }
        timeoutTimer = setTimeout(() => {
          void terminate('timeout');
        }, timeoutMs);
        timeoutTimer.unref?.();
      };

      const onAbort = (): void => {
        void terminate('cancelled');
      };

      request.signal.addEventListener('abort', onAbort, { once: true });
      armTimeout();

      const dataDisposable = proc.onData((chunk) => {
        const appended = appendBounded(rawOutput, chunk, this.maxOutputBytes);
        rawOutput = appended.next;
        if (appended.truncated) {
          truncated = true;
        }
        recentRaw = (recentRaw + chunk).slice(-8192);
        hooks.onData?.(chunk);
        armIdleTimer();
      });

      const exitDisposable = proc.onExit(({ exitCode, signal }) => {
        exited = true;
        clearTimers();
        request.signal.removeEventListener('abort', onAbort);
        this.activeRuns.delete(pid);
        dataDisposable.dispose();
        exitDisposable.dispose();

        const finalize = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          const cleanOutput = stripAnsi(rawOutput);
          let status: AgentRunStatus;
          if (terminationReason === 'cancelled') {
            status = 'cancelled';
          } else if (terminationReason === 'timeout') {
            status = 'timeout';
          } else if (exitCode === 0) {
            status = 'completed';
          } else {
            status = 'failed';
          }

          resolve({
            status,
            exitCode: typeof exitCode === 'number' ? exitCode : null,
            signal: typeof signal === 'number' ? signal : null,
            output: cleanOutput,
            truncated,
            durationMs: Date.now() - startedAt,
          });
        };

        // Ensure process-group cleanup finishes before resolving when cancelled/timed out
        if (killPromise) {
          void killPromise.finally(finalize);
        } else {
          finalize();
        }
      });

      // Handle abort triggered synchronously right before listener attachment
      if (request.signal.aborted) {
        onAbort();
      }
    });
  }
}
