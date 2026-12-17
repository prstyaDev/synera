export type UserRole = 'admin'; // 'friend' ditunda ke v0.2

export type MessageChannel = 'whatsapp' | 'cli';

export type ConfirmationMode = 'never' | 'always' | 'mutating';

export type PendingActionKind = 'command' | 'pty_prompt';

export type AuditStatus = 'success' | 'failed' | 'cancelled';

export interface IncomingMessage {
  id: string;
  channel: MessageChannel;
  senderJid: string; // Sudah dinormalisasi dari @lid ke JID kanonis atau masih @lid untuk lookup
  text: string;
  mediaPath?: string; // Path sementara di /tmp/synera-* (auto-delete)
  timestamp: number;
}

export interface OutgoingAttachment {
  filePath: string; // File .txt atau .diff jika output >= 15 baris
  fileName: string;
  caption?: string;
}

export interface OutgoingPayload {
  recipientJid: string;
  text: string; // Wajib ringkas (< 15 baris) agar nyaman di layar HP
  attachment?: OutgoingAttachment;
}

export interface SkillDefinition {
  name: string;
  description: string;
  allowedRoles: UserRole[];
  confirmationMode: ConfirmationMode;
  dangerousPatterns?: string[]; // Pola perintah/aksi yang memicu konfirmasi 1/2/3
  timeoutMs: number;
  instructions: string; // Isi Markdown di bawah YAML frontmatter
  scriptPath?: string; // Path skrip deterministik opsional di folder skill
}

export interface AgentExecutionRequest {
  cwd: string;
  prompt: string;
  skill?: SkillDefinition;
  signal: AbortSignal; // Untuk /cancel dan timeout
  timeoutMs?: number;
  idlePromptMs?: number;
}

export interface UserRecord {
  jid: string;
  lid: string | null;
  name: string;
  role: UserRole;
  createdAt: number;
}

export interface SessionRecord {
  jid: string;
  activeCwd: string;
  activeModel: string;
  updatedAt: number;
}

export interface PendingActionRecord {
  id: string;
  jid: string;
  kind: PendingActionKind;
  skillName: string;
  summary: string;
  detailPayload: string | null;
  commandSpec: string;
  expiresAt: number;
}

export interface NewPendingAction {
  id?: string;
  jid: string;
  kind: PendingActionKind;
  skillName: string;
  summary: string;
  detailPayload?: string | null;
  commandSpec: unknown;
  expiresAt: number;
}

export interface AuditLogRecord {
  id: number;
  jid: string;
  skillName: string | null;
  inputText: string;
  status: AuditStatus;
  durationMs: number | null;
  createdAt: number;
}

export interface NewAuditLog {
  jid: string;
  skillName?: string | null;
  inputText: string;
  status: AuditStatus;
  durationMs?: number | null;
  createdAt?: number;
}

export interface DatabaseStats {
  userCount: number;
  sessionCount: number;
  activePendingCount: number;
  auditLogCount: number;
  authStateKeyCount: number;
}

export interface JsonCodec {
  replacer: (key: string, value: unknown) => unknown;
  reviver: (key: string, value: unknown) => unknown;
}

export interface AgentPromptEvent {
  pid: number;
  promptLine: string;
  cleanOutput: string;
}

export interface AgentPromptHandle {
  respond: (input: string) => void;
  cancel: () => Promise<void>;
  isAlive: () => boolean;
}

export type AgentRunStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timeout'
  | 'spawn_error';

export interface AgentRunResult {
  status: AgentRunStatus;
  exitCode: number | null;
  signal: number | null;
  output: string;
  truncated: boolean;
  durationMs: number;
  errorMessage?: string;
}

export interface ActiveTaskInfo {
  id: string;
  jid: string;
  cwd: string;
  promptPreview: string;
  startedAt: number;
  pid?: number;
  awaitingPrompt: boolean;
}

export type WaLogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface CoreConfig {
  dbPath: string;
  workspacesDir: string;
  defaultWorkspace: string;
  tmpDir: string;
  agentBin: string;
  agentArgs: string[];
  idlePromptMs: number;
  defaultTimeoutMs: number;
  pendingTtlMs: number;
  countryCode: string;
  waPairPhone?: string;
  allowSelfChat: boolean;
  waLogLevel: WaLogLevel;
  cleanupIntervalMs: number;
  tmpMaxAgeMs: number;
  auditRetentionDays: number;
}

export interface MaintenanceReport {
  prunedPending: number;
  prunedAuditLogs: number;
  removedTempFiles: number;
}

export interface DependencyCheck {
  name: string;
  command: string;
  required: boolean;
  found: boolean;
  version?: string;
  hint?: string;
}
