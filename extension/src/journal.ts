import type { ToolName, ToolArgs, ToolCall, ToolPhase, ToolResult, ToolExecutor, Acknowledgment } from './types';
interface Entry { id?: string; fingerprint: string; state: 'prepared' | 'running' | 'completed'; result?: ToolResult; }
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { sha256 } from './tools';

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
export const fingerprint = (tool: ToolName, args: ToolArgs) => sha256(canonical({ tool, args }));

const READ_ONLY_TOOLS = new Set<ToolName>(['list_files', 'read_file', 'search']);

export class ToolJournal {
  directory: string; tools: ToolExecutor; active: Map<string, Promise<ToolResult>>;
  private pruned = false;
  constructor(directory: string, tools: ToolExecutor) { this.directory = directory; this.tools = tools; this.active = new Map(); }
  private async pruneOld(maxAgeMs = 7 * 24 * 3600 * 1000) {
    if (this.pruned) return;
    this.pruned = true;
    try {
      const cutoff = Date.now() - maxAgeMs;
      for (const name of await fs.readdir(this.directory)) {
        if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
        const full = path.join(this.directory, name);
        const stat = await fs.stat(full).catch(() => null);
        if (stat && stat.isFile() && stat.mtimeMs < cutoff) await fs.unlink(full).catch(() => {});
      }
    } catch { /* Journal directory may not exist yet. */ }
  }
  async save(file: string, value: Entry) {
    await fs.mkdir(this.directory, { recursive: true });
    const tmp = file + '.tmp';
    const handle = await fs.open(tmp, 'w', 0o600);
    try { await handle.writeFile(JSON.stringify(value), 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(tmp, file);
  }
  execute(call: ToolCall, signal: AbortSignal, claim: () => Promise<Acknowledgment>, phase: (value: ToolPhase) => void): Promise<ToolResult> {
    if (this.active.has(call.id)) return this.active.get(call.id)!;
    const work = this.perform(call, signal, claim, phase).finally(() => this.active.delete(call.id));
    this.active.set(call.id, work);
    return work;
  }
  async perform(call: ToolCall, signal: AbortSignal, claim: () => Promise<Acknowledgment>, phase: (value: ToolPhase) => void): Promise<ToolResult> {
    if (!/^[a-f0-9-]{36}$/i.test(call.id) || call.fingerprint !== fingerprint(call.tool, call.args)) throw new Error('Tool fingerprint không hợp lệ');
    if (READ_ONLY_TOOLS.has(call.tool)) {
      await claim();
      if (signal.aborted) return { ok: false, cancelled: true, error: 'Đã dừng' };
      this.tools.adapter.onPhase = phase;
      try { return await this.tools.execute(call.tool, call.args, signal); }
      catch (error) { return { ok: false, error: (error as Error).message }; }
    }
    void this.pruneOld();
    const file = path.join(this.directory, call.id + '.json');
    let entry: Entry | undefined;
    try { entry = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (entry && entry.fingerprint !== call.fingerprint) throw new Error('Tool ID trùng với nội dung khác');
    if (entry?.state === 'completed') return entry.result!;
    if (entry?.state === 'running') {
      let result: ToolResult = { ok: false, unknown: true, error: 'Extension đã dừng khi công cụ đang chạy. Không tự chạy lại; kiểm tra kết quả trước.' };
      if (call.tool === 'write_file') {
        try {
          if (typeof call.args.content !== 'string') throw new Error('Missing content');
          const actual = await this.tools.current(await this.tools.resolve(call.args.path));
          if (actual !== null && sha256(actual) === sha256(call.args.content)) result = { ok: true, path: call.args.path, sha256: sha256(actual), reconciled: true };
        } catch { /* Unsaved or unavailable files remain unknown. */ }
      }
      entry = { ...entry, state: 'completed', result };
      await this.save(file, entry);
      return result;
    }
    entry = { id: call.id, fingerprint: call.fingerprint, state: 'prepared' };
    await this.save(file, entry);
    const acknowledgment = await claim(); // Durable server acknowledgment + exclusive executor lease before any effect.
    if (acknowledgment?.previously_started) {
      const result = { ok: false, unknown: true, error: 'Backend đã ghi nhận lần bắt đầu trước nhưng journal không có kết quả. Không chạy lại công cụ.' };
      await this.save(file, { ...entry, state: 'completed', result });
      return result;
    }
    if (signal.aborted) {
      const result: ToolResult = { ok: false, cancelled: true, error: 'Đã dừng' };
      await this.save(file, { ...entry, state: 'completed', result });
      return result;
    }
    await this.save(file, { ...entry, state: 'running' });
    this.tools.adapter.onPhase = phase;
    let result: ToolResult;
    try { result = await this.tools.execute(call.tool, call.args, signal); }
    catch (error) { result = { ok: false, unknown: true, error: error.message }; }
    await this.save(file, { ...entry, state: 'completed', result });
    return result;
  }
}

