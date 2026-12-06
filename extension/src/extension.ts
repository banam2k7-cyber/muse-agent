import type { AgentStart, AgentConnection, Provider, AgentMode, ToolAdapter } from './types';
import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { WorkspaceTools, sha256 } from './tools';
import { request, connectAgent } from './client';
import { ToolJournal } from './journal';
import { ensureBackend, readToken } from './backend-launcher';
import { collectEditorContext, collectFileDiagnostics } from './editor-context';
import { isDangerousCommand } from './safety';
import { ApprovalManager } from './approvals';
import { normalizeMaxStepsSetting } from './limits';
import { createMessageHandler, renderWebviewHtml } from './webview-host';
import { UpdateManager, DEFAULT_POLL_INTERVAL_MS, type UpdateCache } from './updater';

let view: vscode.WebviewView | undefined, running: AgentConnection | undefined;
let currentRoot = '', sessionId: string | undefined;
let provider: Provider = 'browser';
let runAutoApprove = false;
let starting = false;
let currentRunMode: AgentMode = 'agent';
let extensionContext: vscode.ExtensionContext, output: vscode.OutputChannel;
let checkpointWrites = Promise.resolve();
let contextTimer: NodeJS.Timeout | undefined;
let updateTimer: NodeJS.Timeout | undefined;
let updatePollTimer: NodeJS.Timeout | undefined;
let updater: UpdateManager | undefined;
const approvals = new ApprovalManager();

function normalizeFsPath(p: string) { return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p); }
function config() { return vscode.workspace.getConfiguration('museAgent'); }
function send(event: unknown) { return view?.webview.postMessage(event); }
function recoveryKey() { return 'recovery:' + sha256(normalizeFsPath(currentRoot)); }
function remember(value: AgentStart | undefined) {
  const key = recoveryKey();
  const next = checkpointWrites.then(() => extensionContext.globalState.update(key, value));
  checkpointWrites = next.catch(() => {});
  return next;
}

async function ensureLocalBackend() {
  await ensureBackend({
    rawBackendUrl: config().get<string>('backendUrl')!,
    backendPath: config().get<string>('backendPath'),
    extensionPath: extensionContext.extensionPath,
    currentRoot,
    secrets: extensionContext.secrets,
    expectedVersion: String(extensionContext.extension.packageJSON?.version || ''),
  });
}

async function api<T = Record<string, unknown>>(endpoint: string, method = 'GET', body?: unknown): Promise<T> {
  await ensureLocalBackend();
  return request<T>(config().get<string>('backendUrl')!, await readToken(extensionContext.secrets), endpoint, method, body);
}

async function connect(start: AgentStart, autoApprove = false) {
  await ensureLocalBackend();
  provider = start.provider || provider;
  currentRunMode = start.mode && ['chat', 'edit', 'agent'].includes(start.mode) ? start.mode : 'agent';
  runAutoApprove = autoApprove && currentRunMode === 'agent';
  const tools = createTools(currentRoot);
  const journal = new ToolJournal(path.join(extensionContext.globalStorageUri.fsPath, 'tools', sha256(normalizeFsPath(currentRoot))), tools);
  const connection = connectAgent(config().get<string>('backendUrl')!, await readToken(extensionContext.secrets), start, {
    journal,
    onCheckpoint: remember,
    onEvent: event => {
      if (event.type === 'session' || event.type === 'attached') {
        sessionId = event.session_id;
        extensionContext.globalState.update('session:' + recoveryKey(), { id: sessionId, provider });
      }
      send(event);
    },
    onError: error => send({ type: 'error', message: error.message }),
    onDone: ({ terminal }) => {
      if (running === connection) { running = undefined; runAutoApprove = false; }
      if (terminal) {
        void remember(undefined).catch(() => {});
        send({ type: 'recovery', available: false });
      } else {
        send({ type: 'recovery', available: true });
      }
      send({ type: 'busy', value: false });
    },
  });
  running = connection;
  send({ type: 'busy', value: true });
}

async function chooseRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) throw new Error('Hãy mở một thư mục dự án trong VS Code trước.');
  if (!vscode.workspace.isTrusted) throw new Error('Workspace cần được bạn đánh dấu Trusted để chạy agent.');
  if (folders.some(folder => folder.uri.scheme !== 'file')) throw new Error('Bản thử chỉ hỗ trợ thư mục local.');
  const choice = folders.length === 1 ? folders[0] : (await vscode.window.showQuickPick(
    folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, folder })),
    { title: 'Chọn workspace cho Muse Agent' },
  ))?.folder;
  if (!choice) throw new Error('Chưa chọn workspace.');
  return choice.uri.fsPath;
}

async function ensureRoot() {
  if (currentRoot) return currentRoot;
  currentRoot = await chooseRoot();
  if (!running) {
    const saved = extensionContext.globalState.get<{ id: string; provider: Provider }>('session:' + recoveryKey());
    sessionId = saved?.id;
    provider = saved?.provider || 'browser';
  }
  return currentRoot;
}

async function pushContext() {
  if (!view || !currentRoot) return;
  try {
    const ctx = await collectEditorContext(currentRoot);
    send({
      type: 'context',
      activeFile: ctx.activeFile || null,
      selection: ctx.selection ? { path: ctx.selection.path, start_line: ctx.selection.start_line, end_line: ctx.selection.end_line } : null,
      diagnosticsCount: ctx.diagnostics.length,
    });
  } catch {
    // Ignore transient context read errors while editor state transitions.
  }
}

function scheduleContextPush() {
  if (!view || !currentRoot) return;
  if (contextTimer) clearTimeout(contextTimer);
  contextTimer = setTimeout(() => { pushContext(); }, 250);
}

export function createTools(root: string, overrides: ToolAdapter = {}) {
  const document = (target: string) => vscode.workspace.textDocuments.find(
    doc => doc.uri.scheme === 'file' && normalizeFsPath(doc.uri.fsPath) === normalizeFsPath(target),
  );
  const tools = new WorkspaceTools(root, {
    read: async target => (await vscode.workspace.openTextDocument(vscode.Uri.file(target))).getText(),
    isDirty: target => document(target)?.isDirty ?? false,
    confirmWrite: async change => {
      if (config().get('autoApplyEdits') || runAutoApprove) {
        if (runAutoApprove) output.appendLine(`\n[Turbo tự duyệt] ${change.before === null ? 'Tạo' : 'Sửa'} file: ${change.path}`);
        return true;
      }
      return approvals.confirmWrite(change, Boolean(view), send);
    },
    write: async (target, content, expected) => {
      const uri = vscode.Uri.file(target);
      const edit = new vscode.WorkspaceEdit();
      let beforeText: string | null = null;
      if (expected === null) {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target)));
        await tools.resolve(path.relative(root, target));
        edit.createFile(uri, { overwrite: false, ignoreIfExists: false });
        edit.insert(uri, new vscode.Position(0, 0), content);
      } else {
        const doc = await vscode.workspace.openTextDocument(uri);
        beforeText = doc.getText();
        if (doc.isDirty || sha256(beforeText) !== expected) throw new Error('File đã thay đổi trước khi áp dụng.');
        edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(beforeText.length)), content);
      }
      if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code không áp dụng được thay đổi.');
      const doc = await vscode.workspace.openTextDocument(uri);
      if (!await doc.save()) throw new Error('Đã sửa trong editor nhưng lưu file thất bại; kiểm tra tab có thay đổi chưa lưu.');
      approvals.recordUndo(root, target, beforeText, doc.getText(), expected === null, send);
    },
    confirmCommand: async action => {
      output.appendLine(`\n> ${action.command}\nWorkspace: ${action.cwd}`);
      const danger = isDangerousCommand(action.command);
      if (runAutoApprove && currentRunMode === 'agent' && !danger) {
        output.appendLine('[Turbo tự duyệt] Chạy lệnh an toàn.');
        return true;
      }
      return approvals.confirmCommand(action, danger, Boolean(view), send);
    },
    getDiagnostics: (target, relPath) => collectFileDiagnostics(root, target, relPath),
    onOutput: text => output.append(text),
    ...overrides,
  });
  return tools;
}

async function initializeView(webviewView: vscode.WebviewView) {
  view = webviewView;
  const webview = webviewView.webview;
  webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionContext.extensionUri, 'media')] };
  webview.html = await renderWebviewHtml(extensionContext.extensionPath, extensionContext.extensionUri, webview);
  const handle = createMessageHandler({
    context: extensionContext,
    approvals,
    send,
    ensureRoot,
    getCurrentRoot: () => currentRoot,
    getSessionId: () => sessionId,
    setSessionId: id => { sessionId = id; },
    getProvider: () => provider,
    setProvider: next => { provider = next; },
    getCurrentRunMode: () => currentRunMode,
    getMaxSteps: () => config().get<number>('maxSteps', 0),
    setMaxSteps: async value => {
      const cfg = config();
      const target = cfg.inspect<number>('maxSteps')?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
      await cfg.update('maxSteps', value, target);
    },
    setRunAutoApprove: value => { runAutoApprove = value; },
    setStarting: value => { starting = value; },
    isRunning: () => Boolean(running || starting),
    reconnectRunning: () => running?.reconnect(),
    stopRunning: () => running?.stop(),
    connect,
    remember,
    recoveryKey,
    pushContext,
    api,
    getUpdateState: () => updater?.getState() || { status: 'idle' },
    checkUpdates: force => updater ? updater.checkForUpdates({ force }) : Promise.resolve({ status: 'idle' }),
    installUpdate: () => updater ? updater.installUpdate() : Promise.resolve(),
    reloadWindow: () => updater ? updater.reloadWindow() : Promise.resolve(),
    dismissUpdate: () => updater ? updater.dismiss() : Promise.resolve(),
    openUpdateRelease: () => updater ? updater.openReleases() : Promise.resolve(),
  });
  let disposeSub: vscode.Disposable | undefined;
  const messageSub = webview.onDidReceiveMessage(message => handle(message).catch(error => {
    send({ type: 'error', message: error.message });
    if (!running && !starting) send({ type: 'busy', value: false });
  }));
  const visibilitySub = webviewView.onDidChangeVisibility(() => {
    if (webviewView.visible && updater) {
      void updater.checkForUpdates({ force: false }).catch(() => {});
    }
  });
  disposeSub = webviewView.onDidDispose(() => {
    if (contextTimer) { clearTimeout(contextTimer); contextTimer = undefined; }
    messageSub.dispose();
    visibilitySub.dispose();
    disposeSub?.dispose();
    if (view === webviewView) { runAutoApprove = false; starting = false; approvals.cancelPending(); running?.detach(); view = undefined; }
  });
}

export function activate(context: vscode.ExtensionContext) {
  extensionContext = context;
  output = vscode.window.createOutputChannel('Muse Agent');
  context.subscriptions.push(output);
  updater = new UpdateManager({
    currentVersion: String(context.extension.packageJSON?.version || '0.0.0'),
    storageDir: context.globalStorageUri.fsPath,
    autoCheckEnabled: () =>
      config().get<boolean>('autoCheckUpdates', true) &&
      !process.env.MUSE_TEST_BASE &&
      process.env.MUSE_DISABLE_UPDATE_CHECK !== '1',
    isBusy: () => Boolean(running || starting),
    getCache: () => context.globalState.get<UpdateCache>('updateCache'),
    setCache: async cache => { await context.globalState.update('updateCache', cache); },
    installVsix: async vsixPath => {
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(vsixPath));
    },
    reloadWindow: async () => {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    },
    openExternalUrl: async url => {
      await vscode.env.openExternal(vscode.Uri.parse(url));
    },
    onStateChange: state => { send({ type: 'update', ...state }); },
    onBusyBlocked: message => { send({ type: 'status', message }); },
    log: line => output.appendLine('[Updater] ' + line),
  });
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
    if (!currentRoot) return;
    const folders = vscode.workspace.workspaceFolders || [];
    if (!folders.some(f => f.uri.scheme === 'file' && normalizeFsPath(f.uri.fsPath) === normalizeFsPath(currentRoot))) {
      currentRoot = '';
      sessionId = undefined;
    }
  }));
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => scheduleContextPush()));
  context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(() => scheduleContextPush()));
  context.subscriptions.push(vscode.languages.onDidChangeDiagnostics(() => scheduleContextPush()));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('museAgent.maxSteps')) {
      send({ type: 'settings', maxSteps: normalizeMaxStepsSetting(config().get<number>('maxSteps', 0)) });
    }
  }));
  context.subscriptions.push(approvals.registerPreviewProvider());
  context.subscriptions.push(vscode.commands.registerCommand('museAgent.open', () => vscode.commands.executeCommand('museAgent.chatView.focus').then(undefined, error => vscode.window.showErrorMessage(error.message))));
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('museAgent.chatView', {
    async resolveWebviewView(webviewView) {
      await initializeView(webviewView);
    },
  }, { webviewOptions: { retainContextWhenHidden: true } }));
  context.subscriptions.push(vscode.commands.registerCommand('museAgent.importToken', async () => {
    const choice = await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFolders: false, openLabel: 'Chọn auth-token của backend local' });
    if (!choice?.length) return;
    const value = (await fs.readFile(choice[0].fsPath, 'utf8')).trim();
    if (value.length < 32 || value.length > 500) { vscode.window.showErrorMessage('File token không hợp lệ.'); return; }
    await context.secrets.store('backendToken', value);
    vscode.window.showInformationMessage('Đã lưu token vào SecretStorage của VS Code.');
  }));
  context.subscriptions.push(vscode.commands.registerCommand('museAgent.checkUpdates', async () => {
    await vscode.commands.executeCommand('museAgent.chatView.focus').then(undefined, () => {});
    if (!updater) return;
    const state = await updater.checkForUpdates({ force: true });
    if (state.status === 'idle') {
      if (view) send({ type: 'status', message: 'Bạn đang dùng phiên bản mới nhất.' });
      else vscode.window.showInformationMessage(`Muse Agent v${context.extension.packageJSON?.version || ''} đang là phiên bản mới nhất.`);
    }
  }));
  if (!process.env.MUSE_TEST_BASE && process.env.MUSE_DISABLE_UPDATE_CHECK !== '1') {
    updateTimer = setTimeout(() => {
      void updater?.checkForUpdates({ force: false, bypassCache: true, oncePerSession: true }).catch(() => {});
    }, 1500);
    updateTimer.unref?.();
    updatePollTimer = setInterval(() => {
      void updater?.checkForUpdates({ force: false }).catch(() => {});
    }, DEFAULT_POLL_INTERVAL_MS);
    updatePollTimer.unref?.();
  }
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 10);
  status.text = '$(comment-discussion) Muse Agent';
  status.command = 'museAgent.open';
  status.tooltip = 'Mở chat Muse Agent';
  status.show();
  context.subscriptions.push(status);
  return { createTools };
}

export async function deactivate() {
  if (contextTimer) { clearTimeout(contextTimer); contextTimer = undefined; }
  if (updateTimer) { clearTimeout(updateTimer); updateTimer = undefined; }
  if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = undefined; }
  runAutoApprove = false;
  approvals.cancelPending();
  running?.detach();
  await checkpointWrites;
}
