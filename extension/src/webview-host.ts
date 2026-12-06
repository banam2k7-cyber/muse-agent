import type { AgentMode, AgentStart, AllowedImageMime, AttachedImageRef, BrowserStatus, HistoryResponse, Provider, Session, WebviewMessage, WorkflowKind } from './types';
import type { UpdateBannerState } from './updater';
import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as crypto from 'node:crypto';
import { WorkspaceTools } from './tools';
import { collectEditorContext, collectWorkspaceFiles, detectEnvironment, readAttachedFiles, readProjectInstructions } from './editor-context';
import { ApprovalManager } from './approvals';
import { DEFAULT_MAX_STEPS_BY_MODE, MAX_STEPS_CAP, normalizeMaxStepsSetting, resolveMaxSteps } from './limits';

export { DEFAULT_MAX_STEPS_BY_MODE, MAX_STEPS_CAP, normalizeMaxStepsSetting, resolveMaxSteps };

export interface WebviewHostController {
  readonly context: vscode.ExtensionContext;
  readonly approvals: ApprovalManager;
  send(event: unknown): void;
  ensureRoot(): Promise<string>;
  getCurrentRoot(): string;
  getSessionId(): string | undefined;
  setSessionId(id: string | undefined): void;
  getProvider(): Provider;
  setProvider(provider: Provider): void;
  getCurrentRunMode(): AgentMode;
  getMaxSteps?(): number;
  setMaxSteps?(value: number): Promise<void>;
  setRunAutoApprove(value: boolean): void;
  setStarting?(value: boolean): void;
  isRunning(): boolean;
  reconnectRunning(): void;
  stopRunning(): void;
  connect(start: AgentStart, autoApprove?: boolean): Promise<void>;
  remember(value: AgentStart | undefined): Promise<void>;
  recoveryKey(): string;
  pushContext(): Promise<void>;
  api<T = Record<string, unknown>>(endpoint: string, method?: string, body?: unknown): Promise<T>;
  getUpdateState?(): UpdateBannerState;
  checkUpdates?(force?: boolean): Promise<UpdateBannerState>;
  installUpdate?(): Promise<void>;
  reloadWindow?(): Promise<void>;
  dismissUpdate?(): Promise<void>;
  openUpdateRelease?(): Promise<void>;
}

/** Render the sidebar webview HTML with a fresh CSP nonce and asset URIs. */
export async function renderWebviewHtml(
  extensionPath: string,
  extensionUri: vscode.Uri,
  webview: vscode.Webview,
): Promise<string> {
  const nonce = crypto.randomBytes(24).toString('hex');
  const uri = (file: string) => String(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file)));
  return (await fs.readFile(path.join(extensionPath, 'media', 'chat.html'), 'utf8'))
    .replaceAll('{{CSP}}', webview.cspSource)
    .replaceAll('{{NONCE}}', nonce)
    .replaceAll('{{CSS}}', uri('chat.css'))
    .replaceAll('{{MARKDOWN}}', uri('markdown.js'))
    .replaceAll('{{RENDER_SCRIPT}}', uri('chat-render.js'))
    .replaceAll('{{COMPOSER_SCRIPT}}', uri('chat-composer.js'))
    .replaceAll('{{SCRIPT}}', uri('chat.js'));
}

/** Build the webview message dispatcher bound to the extension controller. */
export function createMessageHandler(ctrl: WebviewHostController): (message: WebviewMessage) => Promise<void> {
  const { context, approvals, send } = ctrl;
  let startAborted = false;

  function readMaxSteps(): number {
    const raw = ctrl.getMaxSteps
      ? ctrl.getMaxSteps()
      : vscode.workspace.getConfiguration('museAgent').get<number>('maxSteps', 0);
    return normalizeMaxStepsSetting(raw);
  }

  async function syncBackendState(): Promise<string> {
    const root = await ctrl.ensureRoot();
    send({ type: 'workspace', path: root });
    send({ type: 'settings', maxSteps: readMaxSteps() });
    await ctrl.pushContext();
    const status = await ctrl.api<BrowserStatus>('/api/status');
    if (status.protocol_version !== 2) throw new Error('Backend cũ; chạy lại backend mới trước khi dùng extension.');
    send({ type: 'backend', ...status });
    return root;
  }

  function syncRunState(): void {
    const recovery = context.globalState.get<AgentStart>(ctrl.recoveryKey());
    send({ type: 'recovery', available: !!recovery && !ctrl.isRunning() });
    if (ctrl.isRunning()) {
      ctrl.reconnectRunning();
      send({ type: 'busy', value: true });
    }
  }

  const handlers: Record<string, (message: WebviewMessage) => Promise<void>> = {
    async approval_response(message) {
      if (!message.approvalId || !approvals.has(message.approvalId)) return;
      const mode = ctrl.getCurrentRunMode();
      if (message.approved && message.autoApproveRun && !approvals.isDangerous(message.approvalId) && (mode === 'agent' || mode === 'edit')) {
        ctrl.setRunAutoApprove(true);
        send({ type: 'status', message: 'Đã bật Turbo (tự duyệt) cho phần còn lại của lượt chạy này.' });
      }
      approvals.resolve(message.approvalId, Boolean(message.approved));
    },

    async openDiff(message) {
      await approvals.openDiff(message.diffId);
    },

    async openFile(message) {
      const root = await ctrl.ensureRoot();
      if (typeof message.path !== 'string' || !message.path) return;
      const target = await new WorkspaceTools(root).resolve(message.path);
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      if (typeof message.line === 'number' && message.line >= 1) {
        const lineIdx = Math.min(Math.max(0, Math.floor(message.line) - 1), Math.max(0, doc.lineCount - 1));
        const pos = new vscode.Position(lineIdx, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    },

    async listFiles() {
      const root = await ctrl.ensureRoot();
      const listing = await new WorkspaceTools(root).list('.');
      send({ type: 'files', files: listing.files });
    },

    async pickFiles() {
      const root = await ctrl.ensureRoot();
      const listing = await new WorkspaceTools(root).list('.');
      if (!listing.files.length) {
        send({ type: 'status', message: 'Không có file nào trong workspace để đính kèm.' });
        return;
      }
      const picked = await vscode.window.showQuickPick(listing.files, { canPickMany: true, title: 'Đính kèm file vào ngữ cảnh Muse Agent' });
      if (picked?.length) send({ type: 'attached', paths: picked.slice(0, 5) });
    },

    async pickImages() {
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: true,
        canSelectFiles: true,
        canSelectFolders: false,
        filters: { 'Hình ảnh': ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
        title: 'Đính kèm ảnh cho Muse Agent',
      });
      if (!uris?.length) return;
      const extMime: Record<string, AllowedImageMime> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
      };
      const images: Array<{ name: string; mime: AllowedImageMime; size: number; data_b64: string }> = [];
      let skipped = 0;
      for (const uri of uris.slice(0, 4)) {
        const ext = path.extname(uri.fsPath).toLowerCase();
        const mime = extMime[ext];
        if (!mime) { skipped++; continue; }
        const buf = await fs.readFile(uri.fsPath);
        if (!buf.length || buf.length > 5 * 1024 * 1024) { skipped++; continue; }
        images.push({
          name: path.basename(uri.fsPath).slice(0, 120),
          mime,
          size: buf.length,
          data_b64: buf.toString('base64'),
        });
      }
      if (images.length) send({ type: 'attached_images', images });
      if (uris.length > 4) {
        send({ type: 'status', message: 'Chỉ chọn tối đa 4 ảnh đầu tiên mỗi lượt.' });
      } else if (skipped > 0) {
        send({ type: 'status', message: `Đã bỏ qua ${skipped} ảnh (chỉ hỗ trợ PNG/JPG/WEBP/GIF ≤ 5 MB).` });
      }
    },

    async draft(message) {
      const root = ctrl.getCurrentRoot();
      if (root && typeof message.prompt === 'string' && message.prompt.length <= 12000 && message.provider && ['demo', 'browser'].includes(message.provider)) {
        await context.globalState.update('draft:' + ctrl.recoveryKey(), { prompt: message.prompt, provider: message.provider });
      }
    },

    async ready(message) {
      if (ctrl.getUpdateState) send({ type: 'update', ...ctrl.getUpdateState() });
      send({ type: 'settings', maxSteps: readMaxSteps() });
      void ctrl.checkUpdates?.(false).catch(() => {});
      const root = await syncBackendState();
      const sid = ctrl.getSessionId();
      if (!message.viewRestored && sid) {
        try {
          const data = await ctrl.api<HistoryResponse>(`/api/sessions/${sid}?workspace=${encodeURIComponent(root)}`);
          send({ type: 'history', ...data });
        } catch {
          ctrl.setSessionId(undefined);
          await context.globalState.update('session:' + ctrl.recoveryKey(), undefined);
        }
      }
      send({ type: 'draft', ...(context.globalState.get('draft:' + ctrl.recoveryKey()) || { prompt: '', provider: 'browser' }) });
      syncRunState();
    },

    async refresh() {
      void ctrl.checkUpdates?.(false).catch(() => {});
      await syncBackendState();
      syncRunState();
    },

    async stop() {
      startAborted = true;
      ctrl.setRunAutoApprove(false);
      ctrl.stopRunning();
      approvals.cancelPending();
      if (!ctrl.isRunning()) {
        if (!ctrl.getCurrentRoot()) return;
        const saved = context.globalState.get<AgentStart>(ctrl.recoveryKey());
        if (saved) {
          try {
            await ctrl.connect({ ...saved, cancel_requested: true });
          } catch {
            await ctrl.remember(undefined);
            send({ type: 'recovery', available: false });
          }
        }
      }
      send({ type: 'status', message: 'Đang gửi yêu cầu dừng tác vụ…' });
    },

    async resume() {
      if (ctrl.isRunning()) {
        ctrl.reconnectRunning();
        return;
      }
      await ctrl.ensureRoot();
      const saved = context.globalState.get<AgentStart>(ctrl.recoveryKey());
      if (saved) {
        await ctrl.connect(saved);
        send({ type: 'recovery', available: false });
      }
    },

    async undo(message) {
      const root = await ctrl.ensureRoot();
      try {
        await approvals.undo(root, message.undoId, send);
      } catch (err) {
        send({ type: 'undo_failed', id: message.undoId });
        throw err;
      }
    },

    async start(message) {
      startAborted = false;
      ctrl.setStarting?.(true);
      try {
        const root = await ctrl.ensureRoot();
        if (context.globalState.get<AgentStart>(ctrl.recoveryKey())) {
          throw new Error('Có tác vụ chưa kết thúc. Bấm Tiếp tục hoặc Dừng trước khi gửi yêu cầu mới.');
        }
        if (!vscode.workspace.isTrusted) throw new Error('Workspace chưa được đánh dấu Trusted.');
        const hasImages = Array.isArray(message.attachedImages) && message.attachedImages.length > 0;
        const workflowKind: WorkflowKind | undefined = message.workflow === 'plan' || message.workflow === 'execute' ? message.workflow : undefined;
        const promptText = typeof message.prompt === 'string' && message.prompt.trim()
          ? message.prompt.trim()
          : (workflowKind === 'execute'
            ? 'Thực thi kế hoạch đã duyệt.'
            : (hasImages ? 'Hãy phân tích hình ảnh đính kèm.' : ''));
        if (!promptText || promptText.length > 12000) {
          throw new Error('Nhập yêu cầu từ 1 đến 12.000 ký tự.');
        }
        const requestedProvider: Provider = message.provider || 'browser';
        if (!['demo', 'browser'].includes(requestedProvider)) throw new Error('Provider không hợp lệ.');
        const requestedMode: AgentMode = message.mode && ['chat', 'edit', 'agent'].includes(message.mode) ? message.mode : 'agent';
        const wantAutoApprove = Boolean(message.autoApprove) && requestedMode === 'agent';
        if (message.demo_language && !['javascript', 'python', 'typescript'].includes(message.demo_language)) {
          throw new Error('Ngôn ngữ demo không hợp lệ.');
        }
        if (ctrl.getProvider() !== requestedProvider) ctrl.setSessionId(undefined);
        ctrl.setProvider(requestedProvider);
        const [editorContext, attachedFiles, workspaceFiles, projectInstructions] = await Promise.all([
          collectEditorContext(root),
          readAttachedFiles(root, message.attachedPaths),
          collectWorkspaceFiles(root, 60),
          readProjectInstructions(root, 4000),
        ]);
        let attachedImages: AttachedImageRef[] = [];
        if (hasImages) {
          const uploaded = await ctrl.api<{ attachments: AttachedImageRef[] }>('/api/attachments', 'POST', {
            images: message.attachedImages!.slice(0, 4),
          });
          attachedImages = uploaded.attachments || [];
        }
        if (startAborted) {
          if (!message.isContinue && ((typeof message.prompt === 'string' && message.prompt) || hasImages)) {
            send({
              type: 'restore_prompt',
              prompt: typeof message.prompt === 'string' ? message.prompt : '',
              ...(hasImages ? { attachedImages: message.attachedImages } : {}),
            });
          }
          return;
        }
        const useSelection = message.includeSelection !== false ? editorContext.selection : undefined;
        const useDiagnostics = message.includeDiagnostics !== false ? editorContext.diagnostics : [];
        send({ type: 'busy', value: true });
        let clientId = context.globalState.get<string>('clientId');
        if (!clientId) {
          clientId = crypto.randomUUID();
          await context.globalState.update('clientId', clientId);
        }
        const startPayload: AgentStart = {
          prompt: promptText,
          workspace: root,
          provider: requestedProvider,
          mode: requestedMode,
          ...(workflowKind ? { workflow: workflowKind } : {}),
          environment: detectEnvironment(),
          session_id: ctrl.getSessionId(),
          active_file: editorContext.activeFile,
          max_steps: resolveMaxSteps(requestedMode, readMaxSteps()),
          ...(useSelection ? { selection: useSelection } : {}),
          ...(useDiagnostics.length ? { diagnostics: useDiagnostics } : {}),
          ...(attachedFiles.length ? { attached_files: attachedFiles } : {}),
          ...(attachedImages.length ? { attached_images: attachedImages } : {}),
          ...(workspaceFiles.length ? { workspace_files: workspaceFiles } : {}),
          ...(projectInstructions ? { project_instructions: projectInstructions } : {}),
          protocol_version: 2,
          client_id: clientId,
          submission_id: crypto.randomUUID(),
          demo_language: message.demo_language || 'python',
        };
        await ctrl.remember(startPayload);
        await context.globalState.update('draft:' + ctrl.recoveryKey(), { prompt: '', provider: requestedProvider });
        try {
          await ctrl.connect(startPayload, wantAutoApprove);
          if (startAborted) {
            ctrl.stopRunning();
            return;
          }
          send({ type: 'user', message: promptText });
        } catch (error) {
          ctrl.setRunAutoApprove(false);
          await ctrl.remember(undefined);
          throw error;
        }
      } catch (error) {
        const hasImgs = Array.isArray(message.attachedImages) && message.attachedImages.length > 0;
        if (!message.isContinue && ((typeof message.prompt === 'string' && message.prompt) || hasImgs)) {
          send({
            type: 'restore_prompt',
            prompt: typeof message.prompt === 'string' ? message.prompt : '',
            ...(hasImgs ? { attachedImages: message.attachedImages } : {}),
          });
        }
        throw error;
      } finally {
        ctrl.setStarting?.(false);
      }
    },

    async new() {
      await ctrl.ensureRoot();
      ctrl.setSessionId(undefined);
      await context.globalState.update('session:' + ctrl.recoveryKey(), undefined);
      send({ type: 'clear' });
    },

    async history() {
      const root = await ctrl.ensureRoot();
      const sessions = await ctrl.api<Session[]>('/api/sessions?workspace=' + encodeURIComponent(root));
      if (!sessions.length) {
        send({ type: 'status', message: 'Workspace này chưa có lịch sử.' });
        return;
      }
      const choice = await vscode.window.showQuickPick(
        sessions.map(item => ({ label: item.title, description: `${item.provider} · ${new Date(item.updated_at).toLocaleString()}`, session: item })),
        { title: 'Mở lại hội thoại Muse Agent' },
      );
      if (!choice) return;
      const data = await ctrl.api<HistoryResponse>(`/api/sessions/${choice.session.id}?workspace=${encodeURIComponent(root)}`);
      ctrl.setSessionId(choice.session.id);
      await context.globalState.update('session:' + ctrl.recoveryKey(), { id: choice.session.id, provider: choice.session.provider });
      ctrl.setProvider(choice.session.provider);
      send({ type: 'history', ...data });
    },

    async saveConfig(message) {
      let savedMaxSteps: number | undefined;
      if (message.maxSteps !== undefined) {
        const nextMaxSteps = normalizeMaxStepsSetting(message.maxSteps);
        if (ctrl.setMaxSteps) await ctrl.setMaxSteps(nextMaxSteps);
        else {
          const cfg = vscode.workspace.getConfiguration('museAgent');
          const target = cfg.inspect<number>('maxSteps')?.workspaceValue !== undefined
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
          await cfg.update('maxSteps', nextMaxSteps, target);
        }
        savedMaxSteps = nextMaxSteps;
        send({ type: 'settings', maxSteps: nextMaxSteps });
      }
      try {
        await ctrl.api('/api/browser/config', 'PUT', message.config);
        const status = await ctrl.api<BrowserStatus>('/api/status');
        send({ type: 'backend', ...status });
        send({
          type: 'status',
          message: status.browser?.headless
            ? 'Đã lưu cấu hình Muse (Chế độ chạy nền Headless). Bạn có thể gửi yêu cầu ngay.'
            : 'Đã lưu cấu hình Muse. Mở trình duyệt và đăng nhập rồi gửi yêu cầu.',
        });
      } catch (err) {
        if (savedMaxSteps !== undefined) {
          const label = savedMaxSteps === 0 ? 'tự động' : String(savedMaxSteps);
          send({ type: 'status', message: `Đã lưu Số bước tối đa (${label}), nhưng chưa lưu được cấu hình trình duyệt.` });
          throw new Error(`Đã lưu Số bước tối đa, nhưng lỗi lưu cấu hình trình duyệt: ${err instanceof Error ? err.message : String(err)}`);
        }
        throw err;
      }
    },

    async openBrowser() {
      const result = await ctrl.api<{ message?: string; focused?: boolean; headless?: boolean }>('/api/browser/open', 'POST');
      const status = await ctrl.api<BrowserStatus>('/api/status');
      send({ type: 'backend', ...status });
      if (!ctrl.isRunning() || result.headless) {
        send({ type: 'status', message: result.message || 'Đã mở trình duyệt Muse.' });
      }
    },

    async probe() {
      const result = await ctrl.api('/api/browser/probe', 'POST');
      send({ type: 'probe', ...result });
    },

    async quota() {
      const result = await ctrl.api('/api/browser/quota', 'POST');
      send({ type: 'quota', ...result });
    },

    async wake() {
      const result = await ctrl.api('/api/browser/wake', 'POST');
      send({ type: 'session_check', ...result });
    },

    async updateCheck() {
      const state = await ctrl.checkUpdates?.(true);
      if (state?.status === 'idle') {
        send({ type: 'status', message: 'Bạn đang dùng phiên bản mới nhất.' });
      }
    },

    async updateInstall() {
      await ctrl.installUpdate?.();
    },

    async updateReload() {
      await ctrl.reloadWindow?.();
    },

    async updateDismiss() {
      await ctrl.dismissUpdate?.();
    },

    async updateOpenRelease() {
      await ctrl.openUpdateRelease?.();
    },
  };
  const busyBlocked = new Set(['undo', 'start', 'new', 'history', 'saveConfig', 'probe', 'quota', 'wake']);

  return async (message: WebviewMessage) => {
    if (!message || typeof message !== 'object' || typeof message.type !== 'string' || !Object.hasOwn(handlers, message.type)) return;
    const fn = handlers[message.type];
    if (busyBlocked.has(message.type) && ctrl.isRunning()) {
      if (message.type === 'undo') send({ type: 'undo_failed', id: message.undoId });
      if (message.type === 'start' && !message.isContinue && ((typeof message.prompt === 'string' && message.prompt) || message.attachedImages?.length)) {
        send({
          type: 'restore_prompt',
          prompt: typeof message.prompt === 'string' ? message.prompt : '',
          ...(message.attachedImages?.length ? { attachedImages: message.attachedImages } : {}),
        });
      }
      throw new Error('Tác vụ đang chạy; bấm Dừng trước khi hoàn tác, đổi chat hoặc cấu hình.');
    }
    await fn(message);
  };
}
