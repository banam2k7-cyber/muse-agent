import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { fingerprint } from '../journal';
import type { ToolArgs, ToolName } from '../types';
import { type AllowedImageMime, MAX_ATTACHED_IMAGES, MAX_IMAGE_BYTES } from './attachments';
import { BrowserProvider, DemoProvider } from './providers';
import type { Action } from './protocol';
import { Store, TERMINAL_STATES, type RunRecord } from './store';
import {
  PLAN_MAX_STEPS,
  type WorkflowRequestKind,
  type WorkflowState,
  buildExecutePhasePrompt,
  buildPlanFinalizeNudge,
  buildPlanPhasePrompt,
  completePlanPhase,
  createPlanState,
  detectWorkflowTrigger,
  evaluateExecuteFinal,
  recordToolOutcome,
  startExecutePhase,
} from './workflow';

import { DEFAULT_MAX_STEPS_BY_MODE, MAX_STEPS_CAP } from '../limits';
export { DEFAULT_MAX_STEPS_BY_MODE, MAX_STEPS_CAP } from '../limits';

export interface AttachedImageRef {
  id: string;
  name: string;
  mime: AllowedImageMime;
  size?: number;
}

export interface StartMessage {
  type: 'start';
  prompt: string;
  workspace: string;
  provider: 'demo' | 'browser';
  mode: 'chat' | 'edit' | 'agent';
  environment: string | null;
  session_id: string | null;
  active_file: string | null;
  selection: { path: string; start_line: number; end_line: number; text: string } | null;
  diagnostics: Array<{ path: string; line: number; severity: 'error' | 'warning'; message: string; source?: string | null }> | null;
  attached_files: Array<{ path: string; content: string }> | null;
  attached_images?: AttachedImageRef[] | null;
  workflow?: WorkflowRequestKind | null;
  workspace_files: string[] | null;
  project_instructions: string | null;
  max_steps: number;
  protocol_version: 2;
  client_id: string;
  submission_id: string;
  demo_language: 'javascript' | 'python' | 'typescript';
}

export function validateStartMessage(raw: unknown): StartMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('StartMessage không hợp lệ');
  const obj = raw as Record<string, unknown>;
  const allowed = new Set([
    'type', 'prompt', 'workspace', 'provider', 'mode', 'workflow', 'environment', 'session_id',
    'active_file', 'selection', 'diagnostics', 'attached_files', 'attached_images', 'workspace_files',
    'project_instructions', 'max_steps', 'protocol_version', 'client_id', 'submission_id', 'demo_language',
  ]);
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) throw new Error(`Trường không hợp lệ: ${k}`);
  }
  if (obj.type !== 'start') throw new Error('Cần type: start');
  if (obj.protocol_version !== 2) throw new Error('Protocol không tương thích');
  if (typeof obj.prompt !== 'string' || obj.prompt.length < 1 || obj.prompt.length > 12000) throw new Error('prompt không hợp lệ');
  if (typeof obj.workspace !== 'string' || obj.workspace.length < 1 || obj.workspace.length > 2000) throw new Error('workspace không hợp lệ');
  if (typeof obj.client_id !== 'string' || obj.client_id.length < 16 || obj.client_id.length > 100) throw new Error('client_id không hợp lệ');
  if (typeof obj.submission_id !== 'string' || obj.submission_id.length < 16 || obj.submission_id.length > 100) throw new Error('submission_id không hợp lệ');

  const provider = obj.provider === undefined ? 'demo' : obj.provider;
  if (provider !== 'demo' && provider !== 'browser') throw new Error('provider không hợp lệ');

  const mode = obj.mode === undefined ? 'agent' : obj.mode;
  if (mode !== 'chat' && mode !== 'edit' && mode !== 'agent') throw new Error('mode không hợp lệ');

  const workflow = obj.workflow === undefined ? null : obj.workflow;
  if (workflow !== null && workflow !== 'plan' && workflow !== 'execute') throw new Error('workflow không hợp lệ');

  const demoLanguage = obj.demo_language === undefined ? 'javascript' : obj.demo_language;
  if (demoLanguage !== 'javascript' && demoLanguage !== 'python' && demoLanguage !== 'typescript') throw new Error('demo_language không hợp lệ');

  const maxSteps = obj.max_steps === undefined || obj.max_steps === null
    ? DEFAULT_MAX_STEPS_BY_MODE[mode]
    : obj.max_steps;
  if (typeof maxSteps !== 'number' || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_STEPS_CAP) {
    throw new Error('max_steps không hợp lệ');
  }

  const environment = obj.environment === undefined ? null : obj.environment;
  if (environment !== null && (typeof environment !== 'string' || environment.length > 120)) throw new Error('environment không hợp lệ');

  const sessionId = obj.session_id === undefined ? null : obj.session_id;
  if (sessionId !== null && typeof sessionId !== 'string') throw new Error('session_id không hợp lệ');

  const activeFile = obj.active_file === undefined ? null : obj.active_file;
  if (activeFile !== null && typeof activeFile !== 'string') throw new Error('active_file không hợp lệ');

  const projectInstructions = obj.project_instructions === undefined ? null : obj.project_instructions;
  if (projectInstructions !== null && (typeof projectInstructions !== 'string' || projectInstructions.length > 4500)) {
    throw new Error('project_instructions không hợp lệ');
  }

  let selection: StartMessage['selection'] = null;
  if (obj.selection !== undefined && obj.selection !== null) {
    const s = obj.selection as Record<string, unknown>;
    if (typeof s !== 'object' || Array.isArray(s)) throw new Error('selection không hợp lệ');
    if (typeof s.path !== 'string' || s.path.length < 1 || s.path.length > 2000) throw new Error('selection.path không hợp lệ');
    if (typeof s.start_line !== 'number' || !Number.isInteger(s.start_line) || s.start_line < 1 || s.start_line > 1000000) throw new Error('selection.start_line không hợp lệ');
    if (typeof s.end_line !== 'number' || !Number.isInteger(s.end_line) || s.end_line < 1 || s.end_line > 1000000) throw new Error('selection.end_line không hợp lệ');
    if (typeof s.text !== 'string' || s.text.length < 1 || s.text.length > 12000) throw new Error('selection.text không hợp lệ');
    selection = { path: s.path, start_line: s.start_line, end_line: s.end_line, text: s.text };
  }

  let diagnostics: StartMessage['diagnostics'] = null;
  if (obj.diagnostics !== undefined && obj.diagnostics !== null) {
    if (!Array.isArray(obj.diagnostics) || obj.diagnostics.length > 30) throw new Error('diagnostics không hợp lệ');
    diagnostics = obj.diagnostics.map(item => {
      const d = item as Record<string, unknown>;
      if (!d || typeof d !== 'object') throw new Error('diagnostic item không hợp lệ');
      if (typeof d.path !== 'string' || d.path.length < 1 || d.path.length > 2000) throw new Error('diagnostic.path không hợp lệ');
      if (typeof d.line !== 'number' || !Number.isInteger(d.line) || d.line < 1 || d.line > 1000000) throw new Error('diagnostic.line không hợp lệ');
      const severity = d.severity === undefined ? 'error' : d.severity;
      if (severity !== 'error' && severity !== 'warning') throw new Error('diagnostic.severity không hợp lệ');
      if (typeof d.message !== 'string' || d.message.length < 1 || d.message.length > 1000) throw new Error('diagnostic.message không hợp lệ');
      const source = d.source === undefined ? null : d.source;
      if (source !== null && (typeof source !== 'string' || source.length > 100)) throw new Error('diagnostic.source không hợp lệ');
      return { path: d.path, line: d.line, severity, message: d.message, source };
    });
  }

  let attachedFiles: StartMessage['attached_files'] = null;
  if (obj.attached_files !== undefined && obj.attached_files !== null) {
    if (!Array.isArray(obj.attached_files) || obj.attached_files.length > 5) throw new Error('attached_files không hợp lệ');
    attachedFiles = obj.attached_files.map(item => {
      const a = item as Record<string, unknown>;
      if (!a || typeof a !== 'object') throw new Error('attached_file không hợp lệ');
      if (typeof a.path !== 'string' || a.path.length < 1 || a.path.length > 2000) throw new Error('attached_file.path không hợp lệ');
      if (typeof a.content !== 'string' || a.content.length > 24000) throw new Error('attached_file.content không hợp lệ');
      return { path: a.path, content: a.content };
    });
  }

  let attachedImages: AttachedImageRef[] | null = null;
  if (obj.attached_images !== undefined && obj.attached_images !== null) {
    if (!Array.isArray(obj.attached_images) || obj.attached_images.length > MAX_ATTACHED_IMAGES) {
      throw new Error('attached_images không hợp lệ');
    }
    attachedImages = obj.attached_images.map(item => {
      const img = item as Record<string, unknown>;
      if (!img || typeof img !== 'object' || Array.isArray(img)) throw new Error('attached_image không hợp lệ');
      if (typeof img.id !== 'string' || !/^[a-f0-9]{16,64}$/.test(img.id)) throw new Error('attached_image.id không hợp lệ');
      if (typeof img.name !== 'string' || img.name.length < 1 || img.name.length > 120) throw new Error('attached_image.name không hợp lệ');
      if (img.mime !== 'image/png' && img.mime !== 'image/jpeg' && img.mime !== 'image/webp' && img.mime !== 'image/gif') {
        throw new Error('attached_image.mime không hợp lệ');
      }
      if (img.size !== undefined && (typeof img.size !== 'number' || !Number.isInteger(img.size) || img.size < 1 || img.size > MAX_IMAGE_BYTES)) {
        throw new Error('attached_image.size không hợp lệ');
      }
      return {
        id: img.id,
        name: img.name,
        mime: img.mime,
        ...(img.size !== undefined ? { size: img.size } : {}),
      };
    });
  }

  let workspaceFiles: StartMessage['workspace_files'] = null;
  if (obj.workspace_files !== undefined && obj.workspace_files !== null) {
    if (!Array.isArray(obj.workspace_files) || obj.workspace_files.length > 80) throw new Error('workspace_files không hợp lệ');
    workspaceFiles = obj.workspace_files.map(item => {
      if (typeof item !== 'string') throw new Error('workspace_files item không hợp lệ');
      return item;
    });
  }

  return {
    type: 'start',
    prompt: obj.prompt,
    workspace: obj.workspace,
    provider,
    mode,
    ...(workflow ? { workflow } : {}),
    environment,
    session_id: sessionId,
    active_file: activeFile,
    selection,
    diagnostics,
    attached_files: attachedFiles,
    ...(attachedImages ? { attached_images: attachedImages } : {}),
    workspace_files: workspaceFiles,
    project_instructions: projectInstructions,
    max_steps: maxSteps,
    protocol_version: 2,
    client_id: obj.client_id,
    submission_id: obj.submission_id,
    demo_language: demoLanguage,
  };
}

class AsyncSignal {
  private flag = false;
  private waiters = new Set<() => void>();

  isSet(): boolean { return this.flag; }

  set(): void {
    this.flag = true;
    for (const resolve of [...this.waiters]) {
      this.waiters.delete(resolve);
      resolve();
    }
  }

  clear(): void { this.flag = false; }

  wait(timeoutMs?: number, abortSignal?: AbortSignal): Promise<boolean> {
    if (this.flag) return Promise.resolve(true);
    if (abortSignal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise<boolean>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onDone = () => {
        if (timer) clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        this.waiters.delete(onDone);
        resolve(this.flag);
      };
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        this.waiters.delete(onDone);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      this.waiters.add(onDone);
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          abortSignal?.removeEventListener('abort', onAbort);
          this.waiters.delete(onDone);
          resolve(false);
        }, timeoutMs);
      }
    });
  }
}

export class Runtime {
  task: Promise<void> | null = null;
  done = false;
  owner: string | null = null;
  readonly aborter = new AbortController();
  readonly changed = new AsyncSignal();
  readonly connected = new AsyncSignal();
  readonly result = new AsyncSignal();
  readonly ephemeral: Array<Record<string, unknown>> = [];
}

function normalizeWorkspace(wsPath: string): string {
  let resolved: string;
  try {
    resolved = fsSync.realpathSync.native(wsPath);
  } catch {
    resolved = path.resolve(wsPath);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface ProviderLike {
  generate(history: unknown[], step: number, ...rest: unknown[]): Promise<Action>;
  chatComplete?(
    prompt: string,
    options?: { attachmentPaths?: string[]; onDelta?: (chunk: string) => void; signal?: AbortSignal },
  ): Promise<{ text: string; prompt_tokens: number; completion_tokens: number; total_tokens: number }>;
}

export class RunManager {
  readonly store: Store;
  readonly browser: BrowserProvider;
  readonly override?: ProviderLike;
  readonly graceMs: number;
  readonly live = new Map<string, Runtime>();
  closing = false;

  constructor(store: Store, browser: BrowserProvider, providerOverride?: ProviderLike, graceMs = 90000) {
    this.store = store;
    this.browser = browser;
    this.override = providerOverride;
    this.graceMs = graceMs;
    for (const row of store.unfinishedRuns()) {
      store.state(row.id, 'needs_reconciliation');
      store.emit(row.id, { type: 'error', message: 'Backend đã khởi động lại. Kiểm tra thay đổi/lệnh trước khi tạo tác vụ mới; không tự chạy lại.', state: 'needs_reconciliation' });
      store.emit(row.id, { type: 'done', state: 'needs_reconciliation' });
    }
  }

  runtime(runId: string): Runtime {
    let rt = this.live.get(runId);
    if (!rt) {
      rt = new Runtime();
      this.live.set(runId, rt);
    }
    return rt;
  }

  emit(runId: string, event: Record<string, unknown>): void {
    this.store.emit(runId, event);
    this.runtime(runId).changed.set();
  }

  emitEphemeral(runId: string, event: Record<string, unknown>): void {
    const rt = this.runtime(runId);
    rt.ephemeral.push({ ...event, run_id: runId });
    if (rt.ephemeral.length > 64) rt.ephemeral.shift();
    rt.changed.set();
  }

  state(runId: string, status: string, message?: string): void {
    this.store.state(runId, status);
    this.emit(runId, { type: 'state', state: status, ...(message ? { message } : {}) });
  }

  start(start: StartMessage): string {
    const existing = this.store.findSubmission(start.client_id, start.submission_id);
    if (existing) {
      let existingData: StartMessage | null = null;
      try {
        existingData = validateStartMessage(JSON.parse(existing.start_data));
      } catch {
        existingData = null;
      }
      if (!existingData || JSON.stringify(existingData) !== JSON.stringify(start)) {
        throw new Error('submission_id đã được dùng với nội dung khác');
      }
      return existing.id;
    }

    const workspace = normalizeWorkspace(start.workspace);
    const active = this.store.activeWorkspaceRun(workspace);
    if (active) {
      throw new Error('Workspace đang có tác vụ; kết nối lại hoặc dừng tác vụ đó trước');
    }

    const session = this.store.session(start.workspace, start.prompt, start.provider, start.session_id);
    const runId = crypto.randomUUID();
    this.store.createRun(runId, start.client_id, start.submission_id, session, workspace, JSON.stringify(start), new Date().toISOString());

    const userEvent: Record<string, unknown> = {
      prompt: start.prompt,
      workspace: start.workspace,
      active_file: start.active_file,
      mode: start.mode,
    };
    if (start.environment) userEvent.environment = start.environment;
    if (start.selection) userEvent.selection = start.selection;
    if (start.diagnostics) userEvent.diagnostics = start.diagnostics;
    if (start.attached_files) userEvent.attached_files = start.attached_files;
    if (start.attached_images?.length) userEvent.attached_images = start.attached_images;
    if (start.workspace_files) userEvent.workspace_files = start.workspace_files.slice(0, 80).map(p => String(p).slice(0, 300));
    if (start.project_instructions) userEvent.project_instructions = start.project_instructions.slice(0, 4500);

    this.store.add(session, 'user', userEvent);
    this.emit(runId, { type: 'session', session_id: session, provider: start.provider });
    const rt = this.runtime(runId);
    rt.task = this.run(runId, start).finally(() => { rt.done = true; });
    return runId;
  }

  attach(runId: string, clientId: string, workspace: string, owner: string, after = 0): RunRecord {
    const row = this.store.run(runId);
    if (!row || row.client_id !== clientId || row.workspace !== normalizeWorkspace(workspace)) {
      throw new Error('Tác vụ không thuộc client/workspace này');
    }
    if (after > row.seq) {
      throw new Error('Cursor vượt sự kiện đã lưu');
    }
    const rt = this.runtime(runId);
    if (rt.owner && rt.owner !== owner) {
      throw Object.assign(new Error('Tác vụ đang có một executor khác kết nối'), { code: 'executor_busy' });
    }
    rt.owner = owner;
    rt.connected.set();
    rt.changed.set();
    return row;
  }

  detach(runId: string, owner: string): void {
    const rt = this.live.get(runId);
    if (rt && rt.owner === owner) {
      rt.owner = null;
      rt.connected.clear();
      const status = this.store.run(runId)?.status;
      if (rt.done || (status && TERMINAL_STATES.has(status))) {
        this.live.delete(runId);
      }
    }
  }

  private async executor(runId: string, signal: AbortSignal): Promise<void> {
    const rt = this.runtime(runId);
    if (!rt.connected.isSet()) {
      this.state(runId, 'reconnecting', 'Đợi extension kết nối lại; chưa gửi thêm công cụ.');
      const ok = await rt.connected.wait(this.graceMs, signal);
      if (!ok) {
        const graceSecs = Math.round(this.graceMs / 1000);
        this.state(runId, 'paused', `Mất kết nối quá ${graceSecs} giây. Bấm Tiếp tục để nối lại tác vụ.`);
        const maxPauseMs = Number(process.env.MUSE_MAX_PAUSE_MS || 1800000);
        const resumed = await rt.connected.wait(maxPauseMs, signal);
        if (!resumed) {
          throw new Error('Tác vụ đã tạm dừng quá lâu do mất kết nối với extension.');
        }
      }
    }
  }

  tool(runId: string): Record<string, unknown> | null {
    return this.store.pendingToolCall(runId);
  }

  accept(runId: string, owner: string, message: Record<string, unknown>): Record<string, unknown> {
    const rt = this.runtime(runId);
    if (rt.owner !== owner) throw new Error('Executor lease không còn hợp lệ');
    const runRow = this.store.run(runId);
    if (!runRow || TERMINAL_STATES.has(runRow.status)) {
      throw new Error('Tác vụ đã kết thúc');
    }
    const row = this.store.getToolCall(String(message.id || ''), runId);
    if (!row || JSON.parse(row.data).fingerprint !== message.fingerprint) {
      throw new Error('Tool ID/fingerprint không khớp');
    }
    const kind = String(message.type);
    if (kind === 'tool_started') {
      this.store.markToolStarted(row.id);
      if (!row.result) this.state(runId, 'awaiting_approval');
    } else if (kind === 'tool_phase') {
      if (message.phase !== 'awaiting_approval' && message.phase !== 'executing_tool') {
        throw new Error('Trạng thái công cụ không hợp lệ');
      }
      if (!row.result) this.state(runId, message.phase);
    } else if (kind === 'tool_result') {
      const result = message.result as Record<string, unknown> | undefined;
      if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.ok !== 'boolean') {
        throw new Error('Kết quả công cụ cần ok kiểu boolean');
      }
      const sortedKeys = Object.keys(result).sort();
      const canonicalObj: Record<string, unknown> = {};
      for (const k of sortedKeys) canonicalObj[k] = result[k];
      const encoded = JSON.stringify(canonicalObj);
      if (row.result && row.result !== encoded) {
        throw new Error('Tool ID đã có kết quả khác; không ghi đè');
      }
      const wasComplete = Boolean(row.result);
      this.store.completeToolCall(row.id, encoded);
      if (!wasComplete) rt.result.set();
    }
    return {
      type: 'ack',
      for: kind,
      id: row.id,
      fingerprint: message.fingerprint,
      previously_started: row.status === 'started',
    };
  }

  async cancel(runId: string): Promise<void> {
    const rt = this.runtime(runId);
    if (rt.task && !rt.done) {
      rt.aborter.abort();
      try { await rt.task; } catch { /* expected cancellation */ }
    } else {
      const row = this.store.run(runId);
      if (row && !TERMINAL_STATES.has(row.status)) {
        const finalState = this.closing ? 'needs_reconciliation' : 'cancelled';
        this.state(runId, finalState);
        this.emit(runId, { type: 'done', state: finalState });
      }
    }
  }

  private async run(runId: string, start: StartMessage): Promise<void> {
    const runRow = this.store.run(runId)!;
    const sessionId = runRow.session_id;
    const provider = this.override || (start.provider === 'demo' ? new DemoProvider(start.demo_language) : this.browser);
    const rt = this.runtime(runId);
    let browserStarted = false;
    let wasCancelled = false;

    try {
      await this.executor(runId, rt.aborter.signal);
      if (provider === this.browser) {
        await this.browser.beginRun(this.store.getSession(sessionId));
        browserStarted = true;
      }

      const seenReadOnly = new Map<string, number>();
      const readOnlyTools = new Set(['list_files', 'read_file', 'search']);
      const trigger = detectWorkflowTrigger(start.prompt, start.workflow);
      const wfKind = trigger.kind;
      const effectiveMode = wfKind === 'plan' ? 'chat' : (wfKind === 'execute' && start.mode === 'chat' ? 'agent' : start.mode);
      const effectiveMaxSteps = wfKind === 'plan' ? Math.min(start.max_steps, PLAN_MAX_STEPS) : start.max_steps;
      let wfState: WorkflowState | null = null;

      if (wfKind === 'plan') {
        const existingWf = this.store.getSession(sessionId)?.workflow_state ?? null;
        const isRevision = Boolean(existingWf?.plan && (existingWf.phase === 'plan' || existingWf.phase === 'awaiting_approval'));
        wfState = createPlanState(trigger.cleanPrompt, existingWf);
        this.store.setWorkflowState(sessionId, wfState);
        this.emit(runId, { type: 'workflow_state', workflow: wfState });
        this.store.add(sessionId, 'system', { message: buildPlanPhasePrompt(trigger.cleanPrompt, isRevision) });
      } else if (wfKind === 'execute') {
        const existingWf = this.store.getSession(sessionId)?.workflow_state ?? null;
        wfState = startExecutePhase(existingWf, trigger.cleanPrompt);
        this.store.setWorkflowState(sessionId, wfState);
        this.emit(runId, { type: 'workflow_state', workflow: wfState });
        this.store.add(sessionId, 'system', { message: buildExecutePhasePrompt(wfState) });
      }

      for (let step = 0; step < effectiveMaxSteps; step++) {
        await this.executor(runId, rt.aborter.signal);
        const requestId = crypto.randomBytes(6).toString('hex');
        this.state(runId, 'generating', `Bước ${step + 1}: đang chờ ${start.provider}.`);
        const progress = (event: Record<string, unknown>) => {
          if (event.type === 'progress') this.emitEphemeral(runId, event);
          else this.emit(runId, event);
        };

        let action: Action;
        if (provider === this.browser) {
          action = await this.browser.generate(
            this.store.history(sessionId),
            step,
            requestId,
            progress,
            effectiveMode,
            rt.aborter.signal,
            step === 0 ? (start.attached_images ?? null) : null,
          );
          this.store.thread(sessionId, this.browser.page?.url() || '', this.browser.cursor, this.browser.promptMode);
        } else if (provider instanceof DemoProvider) {
          action = await provider.generate(this.store.history(sessionId), step);
          action.request_id = requestId;
        } else {
          action = await provider.generate(this.store.history(sessionId), step, requestId, progress, effectiveMode, rt.aborter.signal);
          action.request_id = requestId;
        }
        if (rt.aborter.signal.aborted) throw new DOMException('Aborted', 'AbortError');

        const compactAction: Record<string, unknown> = { ...action };
        for (const k of Object.keys(compactAction)) {
          if (compactAction[k] === null) delete compactAction[k];
        }
        this.store.add(sessionId, 'assistant', compactAction);

        if (action.type === 'final') {
          if (wfKind === 'plan' && wfState) {
            wfState = completePlanPhase(wfState, action.message);
            this.store.setWorkflowState(sessionId, wfState);
            this.store.add(sessionId, 'system', { kind: 'workflow_plan', workflow: wfState });
            this.emit(runId, { type: 'workflow_plan', workflow: wfState });
            this.emit(runId, { type: 'workflow_state', workflow: wfState });
            this.state(runId, 'completed');
            return;
          }
          if (wfKind === 'execute' && wfState) {
            const decision = evaluateExecuteFinal(wfState);
            if (decision.action === 'verify' && step + 1 < effectiveMaxSteps) {
              this.store.setWorkflowState(sessionId, wfState);
              this.emit(runId, { type: 'workflow_state', workflow: wfState });
              this.state(runId, 'verifying', 'Đang kiểm chứng thay đổi (Verify)…');
              this.store.add(sessionId, 'system', { message: decision.prompt });
              continue;
            }
            if (wfState.phase !== 'completed') {
              wfState.phase = 'completed';
              if (wfState.plan?.steps) {
                for (const s of wfState.plan.steps) s.status = 'done';
              }
            }
            this.store.setWorkflowState(sessionId, wfState);
            this.emit(runId, { type: 'workflow_state', workflow: wfState });
          }
          this.emit(runId, { type: 'final', message: action.message });
          this.state(runId, 'completed');
          return;
        }

        const allowedTools: Record<string, Set<string>> = {
          chat: new Set(['list_files', 'read_file', 'search']),
          edit: new Set(['list_files', 'read_file', 'search', 'write_file', 'edit_file']),
          agent: new Set(['list_files', 'read_file', 'search', 'write_file', 'edit_file', 'run_command']),
        };
        const allowed = allowedTools[effectiveMode];
        const specs = action.type === 'tools'
          ? (action.calls || []).map(c => ({ tool: c.tool, args: c.args, message: c.message }))
          : [{ tool: action.tool!, args: action.args, message: action.message }];
        let repeatedReadOnlyThisStep = false;

        for (const spec of specs) {
          if (!allowed.has(spec.tool)) {
            const modeLabel = wfKind === 'plan' ? 'Plan (chỉ-đọc)' : effectiveMode;
            const blocked = { ok: false, error: `Công cụ ${spec.tool} không được phép trong chế độ ${modeLabel}. Hãy trả lời bằng final hoặc chỉ dùng công cụ được phép.` };
            this.store.add(sessionId, 'tool', { tool: spec.tool, ...blocked });
            this.emit(runId, { type: 'tool_result', tool: spec.tool, result: blocked });
            continue;
          }
          await this.executor(runId, rt.aborter.signal);
          const call = {
            type: 'tool_call',
            id: crypto.randomUUID(),
            tool: spec.tool,
            args: spec.args,
            message: spec.message,
            fingerprint: fingerprint(spec.tool as ToolName, spec.args as ToolArgs),
          };
          this.store.insertToolCall(call.id, runId, JSON.stringify(call));
          rt.result.clear();
          this.state(runId, 'awaiting_approval');
          this.emit(runId, call);

          let deadline = performance.now() + 600000;
          let result: Record<string, unknown>;
          while (true) {
            rt.result.clear();
            const row = this.store.getToolCall(call.id);
            if (row?.result) {
              result = JSON.parse(row.result) as Record<string, unknown>;
              break;
            }
            if (!rt.connected.isSet()) {
              await this.executor(runId, rt.aborter.signal);
              deadline = performance.now() + 600000;
            }
            const remaining = Math.min(1000, Math.max(10, deadline - performance.now()));
            await rt.result.wait(remaining, rt.aborter.signal);
            if (performance.now() >= deadline) {
              throw new Error('Hết 10 phút chờ duyệt/kết quả công cụ; kiểm tra thao tác trước khi thử lại');
            }
          }

          this.store.add(sessionId, 'tool', { tool: spec.tool, ...result });
          this.emit(runId, { type: 'tool_result', tool: spec.tool, result, id: call.id });
          if (wfState && wfKind === 'execute' && recordToolOutcome(wfState, spec.tool, spec.args, result)) {
            this.store.setWorkflowState(sessionId, wfState);
            this.emit(runId, { type: 'workflow_state', workflow: wfState });
          }
          if (result.unknown) {
            this.state(runId, 'needs_reconciliation', 'Không rõ công cụ đã chạy đến đâu. Kiểm tra file/lệnh; không tự chạy lại.');
            return;
          }
          if (result.denied) {
            this.emit(runId, { type: 'final', message: 'Đã dừng vì bạn từ chối thao tác.' });
            this.state(runId, 'completed');
            return;
          }
          if (readOnlyTools.has(spec.tool)) {
            if (result.ok) {
              const count = (seenReadOnly.get(call.fingerprint) || 0) + 1;
              seenReadOnly.set(call.fingerprint, count);
              if (count >= 2) repeatedReadOnlyThisStep = true;
            }
          } else if (result.ok) {
            seenReadOnly.clear();
          }
        }
        if (wfKind === 'plan' && step === effectiveMaxSteps - 2) {
          this.store.add(sessionId, 'system', { message: buildPlanFinalizeNudge() });
        } else if (repeatedReadOnlyThisStep) {
          this.store.add(sessionId, 'system', {
            message: 'You already ran the same read-only inspection without any file changes since then. Stop re-checking and finish now by returning {"protocol_version":2,"request_id":"<current request_id>","type":"final","message":"Tóm tắt kết quả bằng tiếng Việt"}.',
          });
        }
      }
      const pauseMsg = `Đã tạm dừng sau ${effectiveMaxSteps} bước. Kiểm tra thay đổi rồi bấm Tiếp tục nếu muốn chạy tiếp.`;
      this.store.add(sessionId, 'system', {
        kind: 'step_limit',
        steps: effectiveMaxSteps,
        mode: effectiveMode,
        message: pauseMsg,
      });
      this.emit(runId, {
        type: 'step_limit',
        steps: effectiveMaxSteps,
        mode: effectiveMode,
        message: pauseMsg,
      });
      this.state(runId, 'completed', `Đã tạm dừng sau ${effectiveMaxSteps} bước.`);
      return;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || rt.aborter.signal.aborted) {
        wasCancelled = true;
        this.store.add(sessionId, 'system', {
          message: this.closing ? 'Backend dừng khi tác vụ chưa kết thúc; cần kiểm tra kết quả.' : 'Bạn đã dừng tác vụ. Kiểm tra kết quả công cụ đang chạy nếu có.',
        });
        this.state(runId, this.closing ? 'needs_reconciliation' : 'cancelled');
      } else {
        const state = (err as { state?: string }).state || 'failed';
        const msg = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
        const rawReply = (err as { rawReply?: string }).rawReply;
        this.store.add(sessionId, 'system', { message: msg });
        this.state(runId, state);
        this.emit(runId, {
          type: 'error',
          message: msg,
          state,
          ...(rawReply ? { detail: rawReply } : {}),
        });
      }
    } finally {
      if (start.attached_images?.length) {
        try { await this.browser.attachments.removeIds(start.attached_images); } catch { /* ignore */ }
      }
      if (browserStarted) {
        try { await this.browser.endRun(wasCancelled); } catch { /* ignore cleanup failure */ }
      }
      const finalStatus = this.store.run(runId)?.status || 'failed';
      this.emit(runId, { type: 'done', state: finalStatus });
      if (rt.owner === null) this.live.delete(runId);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    const runtimes = [...this.live.values()];
    for (const rt of runtimes) {
      if (rt.task && !rt.done) rt.aborter.abort();
    }
    await Promise.allSettled(runtimes.map(rt => rt.task).filter(Boolean));
  }
}
