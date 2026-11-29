import type { CommandAction, WriteChange } from './types';
import * as vscode from 'vscode';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { WorkspaceTools, sha256 } from './tools';

/** Build a compact line diff preview for the inline approval card. */
export function buildDiffPreview(before: string | null, after: string): string {
  const beforeLines = (before ?? '').split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  const diffLines: string[] = [];
  const maxPreview = 24;
  if (before === null) {
    for (const line of afterLines.slice(0, maxPreview)) diffLines.push('+ ' + line);
    if (afterLines.length > maxPreview) diffLines.push(`... (+${afterLines.length - maxPreview} dòng)`);
    return diffLines.join('\n');
  }
  let i = 0;
  while (i < beforeLines.length && i < afterLines.length && beforeLines[i] === afterLines[i]) i++;
  let bEnd = beforeLines.length - 1, aEnd = afterLines.length - 1;
  while (bEnd >= i && aEnd >= i && beforeLines[bEnd] === afterLines[aEnd]) { bEnd--; aEnd--; }
  for (let k = i; k <= bEnd && diffLines.length < maxPreview; k++) diffLines.push('- ' + beforeLines[k]);
  for (let k = i; k <= aEnd && diffLines.length < maxPreview; k++) diffLines.push('+ ' + afterLines[k]);
  if (bEnd - i + aEnd - i + 2 > maxPreview) diffLines.push('... (bấm Xem Diff để xem toàn bộ)');
  return diffLines.join('\n');
}

/** Manages diff previews, pending inline approvals, and per-step undo checkpoints. */
export class ApprovalManager {
  private readonly previews = new Map<string, string>();
  private readonly diffPreviews = new Map<string, { path: string; before: vscode.Uri; after: vscode.Uri }>();
  private readonly pendingApprovals = new Map<string, { resolve: (ok: boolean) => void; dangerous: boolean }>();
  private readonly undoHistory = new Map<string, { id: string; path: string; target: string; before: string | null; afterHash: string }>();

  registerPreviewProvider(): vscode.Disposable {
    return vscode.workspace.registerTextDocumentContentProvider('muse-agent-preview', {
      provideTextDocumentContent: uri => this.previews.get(uri.toString()) ?? '',
    });
  }

  cancelPending(): void {
    for (const item of this.pendingApprovals.values()) item.resolve(false);
    this.pendingApprovals.clear();
  }

  has(approvalId: string): boolean {
    return this.pendingApprovals.has(approvalId);
  }

  isDangerous(approvalId: string): boolean {
    return Boolean(this.pendingApprovals.get(approvalId)?.dangerous);
  }

  resolve(approvalId: string, approved: boolean): boolean {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return false;
    this.pendingApprovals.delete(approvalId);
    pending.resolve(approved);
    return true;
  }

  async confirmWrite(change: WriteChange, hasView: boolean, send: (event: unknown) => void): Promise<boolean> {
    const id = crypto.randomUUID();
    const before = vscode.Uri.parse(`muse-agent-preview:/${id}/before/${encodeURIComponent(change.path)}`);
    const after = vscode.Uri.parse(`muse-agent-preview:/${id}/after/${encodeURIComponent(change.path)}`);
    this.previews.set(before.toString(), change.before ?? '');
    this.previews.set(after.toString(), change.after);
    this.diffPreviews.set(id, { path: change.path, before, after });
    while (this.previews.size > 100) this.previews.delete(this.previews.keys().next().value!);
    while (this.diffPreviews.size > 50) this.diffPreviews.delete(this.diffPreviews.keys().next().value!);
    if (hasView) {
      send({
        type: 'approval_request',
        id,
        kind: 'write',
        path: change.path,
        created: change.before === null,
        preview: buildDiffPreview(change.before, change.after),
      });
      return await new Promise<boolean>(resolve => { this.pendingApprovals.set(id, { resolve, dangerous: false }); });
    }
    await vscode.commands.executeCommand('vscode.diff', before, after, `Muse Agent: ${change.path}`, { preview: true });
    const answer = await vscode.window.showInformationMessage(
      `Áp dụng thay đổi vào ${change.path}?`,
      { modal: true, detail: 'Xem phần khác biệt đang mở. File sẽ được lưu sau khi áp dụng.' },
      'Áp dụng',
    );
    return answer === 'Áp dụng';
  }

  async confirmCommand(
    action: CommandAction,
    danger: string | null,
    hasView: boolean,
    send: (event: unknown) => void,
  ): Promise<boolean> {
    if (hasView) {
      const id = crypto.randomUUID();
      send({
        type: 'approval_request',
        id,
        kind: 'command',
        command: action.command,
        cwd: action.cwd,
        timeout: action.timeout,
        ...(danger ? { warning: danger } : {}),
      });
      return await new Promise<boolean>(resolve => { this.pendingApprovals.set(id, { resolve, dangerous: Boolean(danger) }); });
    }
    const answer = await vscode.window.showWarningMessage(
      'Muse Agent muốn chạy lệnh trên máy bạn',
      {
        modal: true,
        detail: `${action.command}\n\nThư mục: ${action.cwd}\nGiới hạn: ${action.timeout} giây${danger ? '\n\nCảnh báo: ' + danger : ''}\nLệnh shell có thể cài thư viện, truy cập mạng hoặc thay đổi dữ liệu ngoài workspace. Chỉ chạy lệnh bạn đã kiểm tra.`,
      },
      'Chạy lệnh',
    );
    return answer === 'Chạy lệnh';
  }

  async openDiff(diffId?: string): Promise<void> {
    const item = diffId ? this.diffPreviews.get(diffId) : undefined;
    if (item) {
      await vscode.commands.executeCommand('vscode.diff', item.before, item.after, `Muse Agent: ${item.path}`, { preview: true });
    }
  }

  recordUndo(
    root: string,
    target: string,
    before: string | null,
    afterText: string,
    created: boolean,
    send: (event: unknown) => void,
  ): void {
    const undoId = crypto.randomUUID();
    const relPath = path.relative(root, target).split(path.sep).join('/');
    this.undoHistory.set(undoId, { id: undoId, path: relPath, target, before, afterHash: sha256(afterText) });
    while (this.undoHistory.size > 30) this.undoHistory.delete(this.undoHistory.keys().next().value!);
    send({ type: 'checkpoint', id: undoId, path: relPath, created });
  }

  async undo(root: string, undoId: string | undefined, send: (event: unknown) => void): Promise<void> {
    const entry = undoId ? this.undoHistory.get(undoId) : undefined;
    if (!entry) throw new Error('Không tìm thấy mốc hoàn tác này.');
    const resolvedTarget = await new WorkspaceTools(root).resolve(entry.path);
    const uri = vscode.Uri.file(resolvedTarget);
    const doc = await vscode.workspace.openTextDocument(uri);
    if (doc.isDirty || sha256(doc.getText()) !== entry.afterHash) {
      throw new Error(`File ${entry.path} đã thay đổi sau bước sửa này; không thể tự hoàn tác.`);
    }
    if (entry.before === null) {
      await vscode.workspace.fs.delete(uri, { useTrash: false });
    } else {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), entry.before);
      if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code không thể hoàn tác thay đổi.');
      if (!await doc.save()) throw new Error('Hoàn tác trong editor nhưng lưu file thất bại.');
    }
    this.undoHistory.delete(entry.id);
    send({ type: 'undone', id: entry.id, path: entry.path });
  }
}
