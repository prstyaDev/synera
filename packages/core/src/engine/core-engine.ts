import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AgentRunner } from '../agent/agent-runner.js';
import { messages } from '../messages.js';
import { UserQueue } from '../queue/user-queue.js';
import type { SyneraDatabase } from '../storage/database.js';
import type {
  ActiveTaskInfo,
  AgentPromptHandle,
  AuditStatus,
  CoreConfig,
  IncomingMessage,
  OutgoingPayload,
  PendingActionRecord,
  UserRecord,
} from '../types.js';
import { resolvePromptConfirmInput, stripAnsi } from '../utils/ansi.js';
import { ensurePrivateDir } from '../utils/fs-safe.js';
import { normalizeSenderId } from '../utils/jid.js';
import { formatAdaptiveOutput } from '../utils/output.js';
import {
  WorkspacePathError,
  assertPathWithinWorkspaces,
  formatWorkspaceLabel,
  listWorkspaces,
  resolveWorkspacePath,
} from '../utils/workspace.js';

export interface CoreEngineOptions {
  config: CoreConfig;
  db: SyneraDatabase;
  runner: AgentRunner;
  queue?: UserQueue;
  /**
   * Emits proactive messages while a long-running task is in flight
   * (e.g. queued notice, interactive PTY prompt 1/2/3, or TTL expiration).
   */
  onProactiveMessage?: (payload: OutgoingPayload) => void | Promise<void>;
  /**
   * Optional Week 2/3 handler invoked when user confirms `1` on a `kind = 'command'` pending action.
   */
  onConfirmCommand?: (action: PendingActionRecord) => Promise<OutgoingPayload>;
}

interface LiveTaskState {
  info: ActiveTaskInfo;
  controller: AbortController;
  cancelledByUser: boolean;
}

interface LivePromptState {
  actionId: string;
  handle: AgentPromptHandle;
  expiryTimer: NodeJS.Timeout;
}

const MAX_PROMPT_BYTES = 32 * 1024; // 32 KiB guard against ARG_MAX and log bloat
const MAX_AUDIT_INPUT_CHARS = 2_000;

function sanitizeAuditInput(text: string): string {
  const cleaned = stripAnsi(text.replaceAll('\0', '')).trim();
  if (cleaned.length <= MAX_AUDIT_INPUT_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_AUDIT_INPUT_CHARS - 1)}…`;
}

function previewPrompt(text: string, maxLen = 60): string {
  const single = stripAnsi(text.replaceAll('\0', '')).replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) {
    return single;
  }
  return `${single.slice(0, maxLen - 1)}…`;
}

export class CoreEngine {
  private readonly config: CoreConfig;
  private readonly db: SyneraDatabase;
  private readonly runner: AgentRunner;
  private readonly queue: UserQueue;
  private readonly onProactiveMessage?: (payload: OutgoingPayload) => void | Promise<void>;
  private readonly onConfirmCommand?: (action: PendingActionRecord) => Promise<OutgoingPayload>;
  private readonly liveTasks = new Map<string, LiveTaskState>();
  private readonly livePrompts = new Map<string, LivePromptState>();

  constructor(options: CoreEngineOptions) {
    this.config = options.config;
    this.db = options.db;
    this.runner = options.runner;
    this.queue = options.queue ?? new UserQueue();
    this.onProactiveMessage = options.onProactiveMessage;
    this.onConfirmCommand = options.onConfirmCommand;
  }

  start(): { clearedPtyPrompts: number; prunedExpired: number } {
    ensurePrivateDir(this.config.tmpDir);
    const { clearedPtyPrompts } = this.db.runStartupRecovery();
    const prunedExpired = this.db.pruneExpiredPendingActions();
    return { clearedPtyPrompts, prunedExpired };
  }

  async shutdown(): Promise<void> {
    for (const [jid, prompt] of this.livePrompts.entries()) {
      clearTimeout(prompt.expiryTimer);
      this.livePrompts.delete(jid);
    }
    for (const task of this.liveTasks.values()) {
      task.cancelledByUser = true;
      task.controller.abort();
    }
    await this.runner.shutdownAll();
    this.liveTasks.clear();
  }

  getActiveTask(jid: string): ActiveTaskInfo | undefined {
    return this.liveTasks.get(jid)?.info;
  }

  private emitProactive(payload: OutgoingPayload): void {
    if (!this.onProactiveMessage) {
      return;
    }
    try {
      const maybe = this.onProactiveMessage(payload);
      if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
        void (maybe as Promise<void>).catch(() => {
          // Never crash core engine if transport emit fails
        });
      }
    } catch {
      // Ignore sync emitter errors
    }
  }

  private clearLivePrompt(jid: string, actionId?: string): void {
    const live = this.livePrompts.get(jid);
    if (!live) {
      return;
    }
    if (actionId && live.actionId !== actionId) {
      return;
    }
    clearTimeout(live.expiryTimer);
    this.livePrompts.delete(jid);
  }

  private getDefaultCwd(): string {
    const candidate = resolveWorkspacePath(
      this.config.workspacesDir,
      this.config.defaultWorkspace,
      { mustExist: false },
    );
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return fs.realpathSync(candidate);
    }
    return candidate;
  }

  /**
   * Processes an incoming message from WhatsApp or the local CLI simulator.
   * Returns `null` silently for unauthorized senders (allowlist policy).
   */
  async handleMessage(message: IncomingMessage): Promise<OutgoingPayload | null> {
    let normalizedSender: string;
    try {
      normalizedSender = normalizeSenderId(message.senderJid, this.config.countryCode);
    } catch {
      return null;
    }

    const user = this.db.resolveAdminUser(normalizedSender);
    if (!user) {
      // Nomor di luar allowlist diabaikan total tanpa balasan
      return null;
    }

    const replyTo = user.jid;
    const text = message.text.trim();
    if (!text) {
      return null;
    }
    if (text.includes('\0')) {
      return {
        recipientJid: replyTo,
        text: 'Pesan mengandung karakter yang nggak valid, coba kirim ulang ya.',
      };
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_PROMPT_BYTES) {
      return {
        recipientJid: replyTo,
        text: 'Pesannya kepanjangan (maks 32 KB). Coba dipendekin atau dibagi dua ya.',
      };
    }

    // 1. Immediate control commands (bypass queue so user can cancel or inspect live tasks)
    const lower = text.toLowerCase();
    if (lower === '/help' || lower === 'help') {
      return { recipientJid: replyTo, text: messages.helpText() };
    }
    if (lower === '/cancel') {
      return this.handleCancel(user);
    }
    if (lower === '/status') {
      return this.handleStatus(user);
    }
    if (lower === '/tasks') {
      return this.handleTasks(user);
    }

    // 2. Numeric confirmation replies (1 / 2 / 3) when an active pending action exists
    if (text === '1' || text === '2' || text === '3') {
      const pending = this.db.getActivePendingAction(user.jid);
      if (pending) {
        return this.handlePendingReply(user, pending, text);
      }
    }

    // 3. Serialized per-user operations via UserQueue
    const taskId = crypto.randomUUID();
    const { position, promise } = this.queue.enqueue<OutgoingPayload | null>(user.jid, async () => {
      if (lower === '/use' || lower.startsWith('/use ')) {
        const folder = text.slice(4).trim();
        return this.handleUse(user, folder);
      }
      return this.handleAgentPrompt(user, taskId, text);
    });

    if (position > 0) {
      this.emitProactive({
        recipientJid: replyTo,
        text: messages.queuedNotice(position),
      });
    }

    return promise;
  }

  private handleStatus(user: UserRecord): OutgoingPayload {
    const session = this.db.getOrCreateSession(user.jid, this.getDefaultCwd());
    const activeLabel = formatWorkspaceLabel(this.config.workspacesDir, session.activeCwd);
    const snapshot = this.queue.getSnapshot(user.jid).users[0];
    const hasPending = this.db.getActivePendingAction(user.jid) !== null;
    const stats = this.db.getStats();

    return {
      recipientJid: user.jid,
      text: messages.statusText({
        userName: user.name,
        activeLabel,
        runningTask: this.liveTasks.get(user.jid)?.info,
        queuedCount: snapshot?.queued ?? 0,
        hasPending,
        stats,
      }),
    };
  }

  private handleTasks(user: UserRecord): OutgoingPayload {
    const snapshot = this.queue.getSnapshot(user.jid).users[0];
    return {
      recipientJid: user.jid,
      text: messages.tasksText(this.liveTasks.get(user.jid)?.info, snapshot?.queued ?? 0),
    };
  }

  private async handleCancel(user: UserRecord): Promise<OutgoingPayload> {
    const liveTask = this.liveTasks.get(user.jid);
    const livePrompt = this.livePrompts.get(user.jid);
    const deletedPending = this.db.deletePendingActionsForJid(user.jid);

    if (livePrompt) {
      this.clearLivePrompt(user.jid);
      await livePrompt.handle.cancel();
    }

    let hadActive = deletedPending > 0 || Boolean(livePrompt);
    if (liveTask) {
      hadActive = true;
      liveTask.cancelledByUser = true;
      liveTask.controller.abort();
    }

    return {
      recipientJid: user.jid,
      text: messages.cancelledText(hadActive),
    };
  }

  private handleUse(user: UserRecord, folder: string): OutgoingPayload {
    const session = this.db.getOrCreateSession(user.jid, this.getDefaultCwd());
    const activeLabel = formatWorkspaceLabel(this.config.workspacesDir, session.activeCwd);

    if (!folder) {
      const names = listWorkspaces(this.config.workspacesDir);
      return {
        recipientJid: user.jid,
        text: messages.workspaceList(names, activeLabel),
      };
    }

    try {
      const resolved = resolveWorkspacePath(this.config.workspacesDir, folder, {
        mustExist: true,
      });
      this.db.upsertSession({
        jid: user.jid,
        activeCwd: resolved,
        activeModel: session.activeModel,
      });
      const label = formatWorkspaceLabel(this.config.workspacesDir, resolved);
      this.db.insertAuditLog({
        jid: user.jid,
        skillName: 'use',
        inputText: sanitizeAuditInput(`/use ${folder}`),
        status: 'success',
        durationMs: 0,
      });
      return {
        recipientJid: user.jid,
        text: messages.switchedWorkspace(label),
      };
    } catch (err) {
      const reason =
        err instanceof WorkspacePathError ? err.message : 'Folder proyek tidak bisa diakses.';
      this.db.insertAuditLog({
        jid: user.jid,
        skillName: 'use',
        inputText: sanitizeAuditInput(`/use ${folder}`),
        status: 'failed',
        durationMs: 0,
      });
      return {
        recipientJid: user.jid,
        text: messages.workspaceError(reason),
      };
    }
  }

  private async handlePendingReply(
    user: UserRecord,
    pending: PendingActionRecord,
    choice: '1' | '2' | '3',
  ): Promise<OutgoingPayload> {
    if (choice === '2') {
      const detail = pending.detailPayload?.trim() ?? '';
      if (!detail) {
        return { recipientJid: user.jid, text: messages.promptDetailEmptyText() };
      }
      return formatAdaptiveOutput(user.jid, detail, {
        tmpDir: this.config.tmpDir,
        filePrefix: 'prompt-context',
        fileExt: 'txt',
        header: messages.promptDetailHeader(),
        caption: 'Konteks lengkap — balas 1 (lanjut) atau 3 (batal)',
      });
    }

    if (pending.kind === 'pty_prompt') {
      const livePrompt = this.livePrompts.get(user.jid);
      this.db.deletePendingAction(pending.id);
      this.clearLivePrompt(user.jid, pending.id);

      const liveTask = this.liveTasks.get(user.jid);
      if (liveTask) {
        liveTask.info.awaitingPrompt = false;
      }

      if (!livePrompt || livePrompt.actionId !== pending.id || !livePrompt.handle.isAlive()) {
        return { recipientJid: user.jid, text: messages.promptAlreadyGoneText() };
      }

      if (choice === '1') {
        livePrompt.handle.respond(resolvePromptConfirmInput(pending.summary));
        return { recipientJid: user.jid, text: messages.promptAcceptedText() };
      }

      if (liveTask) {
        liveTask.cancelledByUser = true;
      }
      await livePrompt.handle.cancel();
      return { recipientJid: user.jid, text: messages.promptCancelledText() };
    }

    // kind === 'command' (extensible for Week 2/3 mutating skills)
    if (choice === '3') {
      this.db.deletePendingAction(pending.id);
      return { recipientJid: user.jid, text: messages.promptCancelledText() };
    }

    if (!this.onConfirmCommand) {
      return { recipientJid: user.jid, text: messages.commandConfirmNotReadyText() };
    }

    this.db.deletePendingAction(pending.id);
    return this.onConfirmCommand(pending);
  }

  private async handleAgentPrompt(
    user: UserRecord,
    taskId: string,
    prompt: string,
  ): Promise<OutgoingPayload | null> {
    const session = this.db.getOrCreateSession(user.jid, this.getDefaultCwd());
    let safeCwd: string;
    try {
      safeCwd = assertPathWithinWorkspaces(this.config.workspacesDir, session.activeCwd);
    } catch (err) {
      const reason =
        err instanceof WorkspacePathError
          ? err.message
          : 'Folder proyek aktif tidak valid. Pilih lagi lewat `/use` ya.';
      this.db.insertAuditLog({
        jid: user.jid,
        skillName: null,
        inputText: sanitizeAuditInput(prompt),
        status: 'failed',
        durationMs: 0,
      });
      return { recipientJid: user.jid, text: messages.workspaceError(reason) };
    }

    const controller = new AbortController();
    const taskState: LiveTaskState = {
      info: {
        id: taskId,
        jid: user.jid,
        cwd: safeCwd,
        promptPreview: previewPrompt(prompt),
        startedAt: Date.now(),
        awaitingPrompt: false,
      },
      controller,
      cancelledByUser: false,
    };

    this.liveTasks.set(user.jid, taskState);
    let currentPromptActionId: string | null = null;
    let promptExpired = false;

    try {
      const result = await this.runner.run(
        {
          cwd: safeCwd,
          prompt,
          signal: controller.signal,
          timeoutMs: this.config.defaultTimeoutMs,
          idlePromptMs: this.config.idlePromptMs,
        },
        {
          onSpawn: (pid) => {
            taskState.info.pid = pid;
          },
          onPrompt: (event, handle) => {
            const actionId = crypto.randomUUID();
            currentPromptActionId = actionId;
            taskState.info.awaitingPrompt = true;

            const expiresAt = Date.now() + this.config.pendingTtlMs;
            this.db.createPendingAction({
              id: actionId,
              jid: user.jid,
              kind: 'pty_prompt',
              skillName: 'agent',
              summary: event.promptLine,
              detailPayload: event.cleanOutput,
              commandSpec: { pid: event.pid, cwd: safeCwd },
              expiresAt,
            });

            const expiryTimer = setTimeout(() => {
              promptExpired = true;
              this.db.deletePendingAction(actionId);
              this.livePrompts.delete(user.jid);
              taskState.info.awaitingPrompt = false;
              void handle.cancel();
            }, this.config.pendingTtlMs);
            expiryTimer.unref?.();

            this.livePrompts.set(user.jid, { actionId, handle, expiryTimer });
            this.emitProactive({
              recipientJid: user.jid,
              text: messages.promptDetectedText(event.promptLine),
            });
          },
        },
      );

      let auditStatus: AuditStatus;
      let payload: OutgoingPayload | null;

      if (promptExpired) {
        auditStatus = 'cancelled';
        payload = { recipientJid: user.jid, text: messages.pendingExpiredText() };
      } else if (result.status === 'cancelled') {
        auditStatus = 'cancelled';
        payload = taskState.cancelledByUser
          ? null
          : { recipientJid: user.jid, text: messages.cancelledText(true) };
      } else if (result.status === 'timeout') {
        auditStatus = 'failed';
        payload = {
          recipientJid: user.jid,
          text: messages.agentTimeoutText(this.config.defaultTimeoutMs),
        };
      } else if (result.status === 'spawn_error') {
        auditStatus = 'failed';
        const isMissing = /ENOENT|File not found/i.test(result.errorMessage ?? '');
        payload = {
          recipientJid: user.jid,
          text: isMissing
            ? messages.agentMissingBinaryText(this.runner.getBinary())
            : messages.agentSpawnErrorText(result.errorMessage ?? 'error tidak diketahui'),
        };
      } else if (result.status === 'failed') {
        auditStatus = 'failed';
        payload = formatAdaptiveOutput(user.jid, result.output, {
          tmpDir: this.config.tmpDir,
          filePrefix: 'agent-error',
          fileExt: 'txt',
          header: messages.agentFailedHeader(result.exitCode, result.durationMs),
          emptyText: messages.agentFailedHeader(result.exitCode, result.durationMs),
        });
      } else {
        auditStatus = 'success';
        payload = formatAdaptiveOutput(user.jid, result.output, {
          tmpDir: this.config.tmpDir,
          filePrefix: 'agent-output',
          fileExt: 'txt',
          header: messages.agentDoneHeader(result.durationMs, result.truncated),
          emptyText: messages.agentDoneEmptyText(result.durationMs),
        });
      }

      this.db.insertAuditLog({
        jid: user.jid,
        skillName: null,
        inputText: sanitizeAuditInput(prompt),
        status: auditStatus,
        durationMs: result.durationMs,
      });

      return payload;
    } finally {
      if (currentPromptActionId) {
        this.db.deletePendingAction(currentPromptActionId);
        this.clearLivePrompt(user.jid, currentPromptActionId);
      }
      this.liveTasks.delete(user.jid);
    }
  }
}
