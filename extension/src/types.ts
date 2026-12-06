export type ToolName = 'list_files' | 'read_file' | 'search' | 'write_file' | 'edit_file' | 'run_command';
export type Provider = 'demo' | 'browser';
export type AgentMode = 'chat' | 'edit' | 'agent';
export type WorkflowKind = 'plan' | 'execute';
export type DemoLanguage = 'javascript' | 'python' | 'typescript';
export type ToolPhase = 'awaiting_approval' | 'executing_tool';
export interface SelectionContext { path: string; start_line: number; end_line: number; text: string; }
export interface DiagnosticItem { path: string; line: number; severity: 'error' | 'warning'; message: string; source?: string; }
export interface AttachedFile { path: string; content: string; }
export type AllowedImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export interface AttachedImageRef { id: string; name: string; mime: AllowedImageMime; size?: number; }
export interface AttachedImageUpload { name: string; mime: AllowedImageMime; size?: number; data_b64: string; }
export interface ToolArgs {
  path?: string; query?: string; content?: string; expected_sha256?: string | null;
  old_text?: string; new_text?: string; replace_all?: boolean;
  command?: string; cwd?: string; timeout_seconds?: number;
  start_line?: number; end_line?: number;
}
export interface ToolResult {
  ok: boolean; error?: string; output?: string; sha256?: string; path?: string;
  denied?: boolean; unknown?: boolean; cancelled?: boolean; reconciled?: boolean;
  [key: string]: unknown;
}
export interface ToolCall { type: 'tool_call'; id: string; tool: ToolName; args: ToolArgs; fingerprint: string; message?: string; }
export interface Acknowledgment { previously_started?: boolean; }
export interface AgentStart {
  prompt: string; workspace: string; provider?: Provider; mode?: AgentMode; workflow?: WorkflowKind; environment?: string; session_id?: string; active_file?: string;
  selection?: SelectionContext; diagnostics?: DiagnosticItem[]; attached_files?: AttachedFile[]; attached_images?: AttachedImageRef[]; workspace_files?: string[]; project_instructions?: string;
  max_steps?: number; protocol_version?: 2; client_id?: string; submission_id?: string;
  run_id?: string; last_seq?: number; cancel_requested?: boolean;
  demo_language?: DemoLanguage;
}
export interface AgentConnection { done: Promise<void>; stop(): void; detach(): void; reconnect(): void; disconnect(): void; }
export interface TransportEvent {
  type: string; id?: string; tool?: ToolName; args?: ToolArgs; fingerprint?: string;
  seq?: number; run_id?: string; session_id?: string; protocol_version?: number;
  for?: string; previously_started?: boolean; fatal?: boolean; code?: string; message?: string;
  [key: string]: unknown;
}
export interface WriteChange { path: string; target: string; before: string | null; after: string; }
export interface CommandAction { command: string; cwd: string; timeout: number; }
export interface ToolAdapter {
  read?: (target: string) => Promise<string>;
  isDirty?: (target: string) => boolean;
  write?: (target: string, content: string, expected: string | null) => Promise<void>;
  confirmWrite?: (change: WriteChange) => Promise<boolean>;
  confirmCommand?: (action: CommandAction) => Promise<boolean>;
  getDiagnostics?: (target: string, relPath: string) => Promise<DiagnosticItem[]>;
  onOutput?: (text: string) => void;
  onPhase?: (phase: ToolPhase) => void;
}
export interface ToolExecutor {
  adapter: ToolAdapter;
  execute(tool: ToolName, args: ToolArgs, signal?: AbortSignal): Promise<ToolResult>;
  current(target: string): Promise<string | null>;
  resolve(relative?: string, options?: {directory?: boolean}): Promise<string>;
}
export interface JournalExecutor {
  execute(call: ToolCall, signal: AbortSignal, claim: () => Promise<Acknowledgment>, phase: (value: ToolPhase) => void): Promise<ToolResult>;
}
export interface AgentHandlers {
  journal?: JournalExecutor;
  execute?: (tool: ToolName, args: ToolArgs, signal: AbortSignal) => Promise<ToolResult>;
  onCheckpoint?: (start: AgentStart) => unknown;
  onEvent?: (event: TransportEvent) => unknown;
  onError?: (error: Error) => unknown;
  onDone?: (result: {terminal: boolean}) => unknown;
}
export interface Session { id: string; title: string; provider: Provider; updated_at: string; }
export interface HistoryResponse { session: Session; events: unknown[]; }
export interface QuotaInfo {
  found?: boolean;
  plan?: string;
  weekly_used_pct?: number;
  weekly_reset?: string;
  extra_used_pct?: number;
  extra_left?: string;
  extra_expires?: string;
  checked_at?: number;
  raw?: string;
}
export interface SessionInfo {
  supported?: boolean;
  ok?: boolean;
  auth_required?: boolean;
  status?: string;
  vm_id?: string | null;
  vm_state?: string | null;
  wake_requested?: boolean;
  checked_at?: number;
}
export interface BrowserStatus { protocol_version: number; browser: Record<string, unknown>; browser_open: boolean; browser_busy: boolean; quota?: QuotaInfo | null; session_info?: SessionInfo | null; }
export interface WebviewMessage {
  type: string; prompt?: string; provider?: Provider; mode?: AgentMode; workflow?: WorkflowKind; viewRestored?: boolean; config?: unknown;
  demo_language?: DemoLanguage;
  autoApprove?: boolean; autoApproveRun?: boolean;
  includeSelection?: boolean; includeDiagnostics?: boolean; attachedPaths?: string[]; attachedImages?: AttachedImageUpload[];
  approvalId?: string; approved?: boolean; diffId?: string; undoId?: string;
  path?: string; line?: number;
  isContinue?: boolean;
  maxSteps?: number;
}
