import * as vscode from 'vscode';
import * as path from 'node:path';
import type { AttachedFile, DiagnosticItem, SelectionContext } from './types';
import { WorkspaceTools } from './tools';

export function detectEnvironment(): string {
  if (process.platform === 'win32') return 'Windows (PowerShell)';
  if (process.platform === 'linux' && process.env.WSL_DISTRO_NAME) return `Linux WSL (${process.env.WSL_DISTRO_NAME}, bash)`;
  if (process.platform === 'darwin') return 'macOS (sh/zsh)';
  return 'Linux (sh/bash)';
}

export async function collectEditorContext(root: string): Promise<{ activeFile?: string; selection?: SelectionContext; diagnostics: DiagnosticItem[] }> {
  const tools = new WorkspaceTools(root);
  const safeRelative = async (uri: vscode.Uri): Promise<string | undefined> => {
    if (uri.scheme !== 'file') return undefined;
    const relative = path.relative(root, uri.fsPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
    const normalized = relative.split(path.sep).join('/');
    try {
      await tools.resolve(normalized);
      return normalized;
    } catch {
      return undefined;
    }
  };

  const activeEditor = vscode.window.activeTextEditor;
  const activeFile = activeEditor ? await safeRelative(activeEditor.document.uri) : undefined;

  let selection: SelectionContext | undefined;
  const selectionEditor = activeEditor && !activeEditor.selection.isEmpty
    ? activeEditor
    : vscode.window.visibleTextEditors.find(item => item.document.uri.scheme === 'file' && !item.selection.isEmpty);
  if (selectionEditor) {
    const selPath = await safeRelative(selectionEditor.document.uri);
    const text = selectionEditor.document.getText(selectionEditor.selection);
    if (selPath && text.trim()) {
      selection = {
        path: selPath,
        start_line: selectionEditor.selection.start.line + 1,
        end_line: selectionEditor.selection.end.line + 1,
        text: text.slice(0, 12000),
      };
    }
  }

  const activeErrors: DiagnosticItem[] = [];
  const otherErrors: DiagnosticItem[] = [];
  for (const [uri, list] of vscode.languages.getDiagnostics()) {
    const errors = list.filter(item => item.severity === vscode.DiagnosticSeverity.Error && item.message.trim());
    if (!errors.length) continue;
    const relPath = await safeRelative(uri);
    if (!relPath) continue;
    const bucket = relPath === activeFile ? activeErrors : otherErrors;
    for (const item of errors) {
      if (activeErrors.length + otherErrors.length >= 20 && bucket === otherErrors) break;
      const entry: DiagnosticItem = {
        path: relPath,
        line: item.range.start.line + 1,
        severity: 'error',
        message: item.message.trim().slice(0, 500),
        ...(item.source ? { source: String(item.source).slice(0, 100) } : {}),
      };
      bucket.push(entry);
    }
  }
  const diagnostics = [...activeErrors, ...otherErrors].slice(0, 20);
  return { activeFile, selection, diagnostics };
}

const normalizeTarget = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);

export async function collectFileDiagnostics(root: string, target: string, relPath: string, waitMs = 350): Promise<DiagnosticItem[]> {
  let disposable: { dispose(): unknown } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  try {
    const wanted = normalizeTarget(target);
    await new Promise<void>(resolve => {
      timer = setTimeout(resolve, Math.max(0, waitMs));
      disposable = vscode.languages.onDidChangeDiagnostics(event => {
        if (settle || !event.uris.some(uri => uri.scheme === 'file' && normalizeTarget(uri.fsPath) === wanted)) return;
        settle = setTimeout(resolve, 80);
      });
    });
    const items = vscode.languages.getDiagnostics(vscode.Uri.file(target));
    const rank = (severity: 'error' | 'warning') => severity === 'error' ? 0 : 1;
    const result: DiagnosticItem[] = [];
    for (const item of items) {
      const severity = item.severity === vscode.DiagnosticSeverity.Error ? 'error'
        : item.severity === vscode.DiagnosticSeverity.Warning ? 'warning' : undefined;
      const message = typeof item.message === 'string' ? item.message.trim() : '';
      if (!severity || !message) continue;
      result.push({
        path: relPath,
        line: item.range.start.line + 1,
        severity,
        message: message.slice(0, 400),
        ...(item.source ? { source: String(item.source).slice(0, 80) } : {}),
      });
    }
    result.sort((a, b) => rank(a.severity) - rank(b.severity) || a.line - b.line);
    return result.slice(0, 15);
  } catch {
    return [];
  } finally {
    try { disposable?.dispose(); } catch { /* ignore */ }
    if (timer) clearTimeout(timer);
    if (settle) clearTimeout(settle);
  }
}

export async function readAttachedFiles(root: string, attachedPaths?: string[]): Promise<AttachedFile[]> {
  if (!Array.isArray(attachedPaths) || !attachedPaths.length) return [];
  const tools = new WorkspaceTools(root);
  const attached: AttachedFile[] = [];
  for (const rel of attachedPaths.slice(0, 5)) {
    if (typeof rel !== 'string' || !rel) continue;
    try {
      const target = await tools.resolve(rel);
      const content = await tools.readText(target);
      attached.push({ path: rel, content: content.slice(0, 24000) });
    } catch {
      // Skip unreadable or ignored files safely.
    }
  }
  return attached;
}

export async function collectWorkspaceFiles(root: string, limit = 60): Promise<string[]> {
  try {
    const listing = await new WorkspaceTools(root).list('.');
    return (listing.files || []).slice(0, limit);
  } catch {
    return [];
  }
}

export async function readProjectInstructions(root: string, maxChars = 4000): Promise<string | undefined> {
  const candidates = ['AGENTS.md', 'CLAUDE.md', '.muserules', '.cursorrules'];
  const tools = new WorkspaceTools(root);
  for (const name of candidates) {
    try {
      const target = await tools.resolve(name);
      const raw = (await tools.readText(target)).trim();
      if (!raw) continue;
      const body = raw.length > maxChars ? raw.slice(0, maxChars) + '\n... [truncated]' : raw;
      return `[Source: ${name}]\n${body}`.slice(0, 4400);
    } catch {
      // File missing, ignored by .museignore, or unreadable.
    }
  }
  return undefined;
}
