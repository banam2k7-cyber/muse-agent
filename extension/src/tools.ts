import type { ToolArgs, ToolAdapter, ToolResult, ToolName, DiagnosticItem } from './types';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import ignore, { type Ignore } from 'ignore';

const MAX_FILE = 200000;
const SKIP = new Set(['.git', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.agent-data', 'browser-profile', '.ssh', '.aws', '.azure', 'dist', 'build', 'target', 'coverage', 'artifacts', '.cache', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.vscode-test', '.profile', '.test-journal']);
const sha256 = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const secretName = (name: string) => /^\.env(?:\.|$)/i.test(name) || /^(?:\.npmrc|\.pypirc|credentials(?:\.json)?|auth-token|id_rsa|id_ed25519)$/i.test(name) || /\.(?:pem|key|p12|pfx)$/i.test(name);
const inside = (root: string, target: string) => { const rel = path.relative(root, target); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)); };
const cancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw new Error('Tác vụ đã dừng'); };
const validLine = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1000000;
const MAX_DIAGNOSTICS = 15;

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const raw = text.split(/\r?\n/);
  if (raw.length > 1 && raw[raw.length - 1] === '') raw.pop();
  return raw;
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
const tokens = (text: string) => new Set(text.toLowerCase().split(/[^\p{L}\p{N}_$]+/u).filter(Boolean));
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

/** Deterministic closest-match finder used to help the model repair a failed edit_file old_text. */
export function findNearbyMatch(before: string, oldText: string): { startLine: number; endLine: number; snippet: string } | null {
  const lines = splitLines(before);
  const anchors = oldText.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 25);
  if (!lines.length || !anchors.length) return null;
  const anchorSet = new Set(anchors);
  const anchorSquashedSet = new Set(anchors.map(squash));
  const anchorTokens = anchors.map(tokens);
  const lineScores = new Float64Array(lines.length);
  for (let j = 0; j < lines.length; j++) {
    const t = lines[j].trim();
    if (!t) continue;
    if (anchorSet.has(t)) {
      lineScores[j] = 1;
      continue;
    }
    if (anchorSquashedSet.has(squash(t))) {
      lineScores[j] = 0.9;
      continue;
    }
    const lt = tokens(t);
    let maxScore = 0;
    for (let a = 0; a < anchorTokens.length; a++) {
      const s = 0.6 * jaccard(lt, anchorTokens[a]);
      if (s > maxScore) maxScore = s;
    }
    if (maxScore >= 0.5) lineScores[j] = maxScore;
  }
  const windowSize = Math.max(1, Math.min(oldText.split(/\r?\n/).length, 25));
  let best = { score: 0, exact: 0, start: -1, end: -1 };
  for (let i = 0; i < lines.length; i++) {
    let total = 0, exact = 0, first = -1, last = -1;
    const limit = Math.min(lines.length, i + windowSize);
    for (let j = i; j < limit; j++) {
      const lineScore = lineScores[j];
      if (lineScore >= 0.5) {
        total += lineScore;
        if (lineScore >= 0.9) exact++;
        if (first === -1) first = j;
        last = j;
      }
    }
    if (first === -1) continue;
    const score = total / anchors.length;
    if (score > best.score || (score === best.score && exact > best.exact)) best = { score, exact, start: first, end: last };
  }
  if (best.start === -1 || (best.score < 0.35 && best.exact === 0)) return null;
  let from = Math.max(0, best.start - 4), to = Math.min(lines.length - 1, best.end + 4);
  if (to - from + 1 > 25) to = from + 24;
  const build = () => {
    const out: string[] = [];
    for (let i = from; i <= to; i++) out.push(`${i + 1}: ${lines[i]}`);
    return out.join('\n');
  };
  let snippet = build();
  while (snippet.length > 1500 && to > best.end && to > from) { to--; snippet = build(); }
  while (snippet.length > 1500 && from < best.start && from < to) { from++; snippet = build(); }
  if (snippet.length > 1500) snippet = snippet.slice(0, 1500);
  return { startLine: from + 1, endLine: to + 1, snippet };
}

export class WorkspaceTools {
  root: string;
  adapter: ToolAdapter;
  private ignoreRules?: Promise<Ignore>;
  private realRootPromise?: Promise<string>;
  constructor(root: string, adapter: ToolAdapter = {}) {
    this.root = path.resolve(root);
    this.adapter = adapter;
  }

  private realRoot(): Promise<string> {
    return this.realRootPromise ??= fs.realpath(this.root);
  }

  private rules(): Promise<Ignore> {
    return this.ignoreRules ??= (async () => {
      const rules = ignore();
      for (const name of ['.gitignore', '.museignore']) {
        try {
          const file = path.join(this.root, name);
          const stat = await fs.lstat(file);
          if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 32768)
            rules.add(await fs.readFile(file, 'utf8'));
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return rules;
    })();
  }

  async resolve(relative: string = '.', { directory = false }: {directory?: boolean} = {}) {
    if (typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative) || /^[a-z]:/i.test(relative) || relative.includes(':')) throw new Error('Chỉ dùng đường dẫn tương đối trong workspace');
    const segments = relative.split(/[\\/]/);
    if (segments.some(part => SKIP.has(part.toLowerCase()) || secretName(part) || /[. ]$/.test(part) && part !== '.' && part !== '..')) throw new Error('Không truy cập thư mục hệ thống, dependency hoặc file bí mật');
    const target = path.resolve(this.root, relative);
    if (!inside(this.root, target)) throw new Error('Đường dẫn nằm ngoài workspace');
    const normalized = path.relative(this.root, target).split(path.sep).join('/');
    if (normalized && (await this.rules()).ignores(normalized + (directory ? '/' : ''))) throw new Error('File bị loại khỏi context bởi .gitignore/.museignore');
    const realRoot = await this.realRoot();
    if (normalized) {
      let cur = this.root;
      for (const part of normalized.split('/')) {
        cur = path.join(cur, part);
        let st;
        try {
          st = await fs.lstat(cur);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') break;
          throw error;
        }
        if (st.isSymbolicLink()) {
          let real: string;
          try {
            real = await fs.realpath(cur);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
              throw new Error('Không cho phép dùng symlink hỏng (dangling symlink)');
            }
            throw error;
          }
          if (!inside(realRoot, real)) throw new Error('Symlink/junction trỏ ra ngoài workspace');
        }
      }
    }
    let ancestor = target;
    let resolvedReal = realRoot;
    while (true) {
      try {
        const real = await fs.realpath(ancestor);
        if (!inside(realRoot, real)) throw new Error('Symlink/junction trỏ ra ngoài workspace');
        resolvedReal = real;
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw error;
        ancestor = parent;
      }
    }
    const trailing = path.relative(ancestor, target);
    const canonicalTarget = trailing ? path.resolve(resolvedReal, trailing) : resolvedReal;
    if (!inside(realRoot, canonicalTarget)) throw new Error('Symlink/junction trỏ ra ngoài workspace');
    const canonicalRel = path.relative(realRoot, canonicalTarget).split(path.sep).join('/');
    if (canonicalRel) {
      const canonicalSegments = canonicalRel.split('/');
      if (canonicalSegments.some(part => SKIP.has(part.toLowerCase()) || secretName(part) || /[. ]$/.test(part) && part !== '.' && part !== '..')) {
        throw new Error('Không truy cập thư mục hệ thống, dependency hoặc file bí mật');
      }
      if ((await this.rules()).ignores(canonicalRel + (directory ? '/' : ''))) {
        throw new Error('File bị loại khỏi context bởi .gitignore/.museignore');
      }
    }
    if (directory && !(await fs.stat(target)).isDirectory()) throw new Error('cwd/path cần là thư mục');
    return target;
  }

  private async readDiskText(target: string) {
    const stat = await fs.stat(target);
    if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('Chỉ đọc file văn bản tối đa 200KB');
    const buffer = await fs.readFile(target);
    if (buffer.length > MAX_FILE || buffer.includes(0)) throw new Error('File nhị phân hoặc quá lớn');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  }

  async readText(target: string) {
    if (!this.adapter.read) return this.readDiskText(target);
    const stat = await fs.stat(target);
    if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('Chỉ đọc file văn bản tối đa 200KB');
    const text = await this.adapter.read(target);
    if (Buffer.byteLength(text, 'utf8') > MAX_FILE || text.includes('\0')) throw new Error('File nhị phân hoặc quá lớn');
    return text;
  }

  async list(relative: string = '.') {
    const start = await this.resolve(relative, { directory: true });
    const realRoot = await this.realRoot();
    const rules = await this.rules();
    const files: string[] = [];
    let scanned = 0, truncated = false;
    const walk = async (dir: string, depth: number) => {
      if (depth > 12) { truncated = true; return; }
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (++scanned > 6000 || files.length >= 300) { truncated = true; return; }
        if (SKIP.has(entry.name.toLowerCase()) || secretName(entry.name) || entry.isSymbolicLink() || /[. ]$/.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = path.relative(this.root, full).split(path.sep).join('/');
        if (!rel || rules.ignores(rel + (entry.isDirectory() ? '/' : ''))) continue;
        if (entry.isDirectory()) {
          try {
            if (!inside(realRoot, await fs.realpath(full))) continue;
          } catch {
            continue;
          }
          await walk(full, depth + 1);
        }
        else if (entry.isFile()) files.push(rel);
        if (scanned > 6000 || files.length >= 300) { truncated = true; return; }
      }
    };
    await walk(start, 0);
    return { files, truncated };
  }

  async execute(tool: ToolName, args: ToolArgs, signal?: AbortSignal): Promise<ToolResult> {
    this.ignoreRules = undefined;
    this.realRootPromise = undefined;
    try {
      cancelled(signal);
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('args cần là object');
      switch (tool) {
        case 'list_files': return { ok: true, ...await this.list(args.path ?? '.') };
        case 'read_file': {
          const target = await this.resolve(args.path);
          for (const key of ['start_line', 'end_line'] as const) {
            if (args[key] !== undefined && !validLine(args[key])) throw new Error(`${key} cần là số nguyên từ 1 đến 1000000`);
          }
          if (args.start_line !== undefined && args.end_line !== undefined && args.end_line < args.start_line) throw new Error('end_line phải lớn hơn hoặc bằng start_line');
          const fullContent = await this.readText(target);
          const fullHash = sha256(fullContent);
          const lines = splitLines(fullContent);
          const totalLines = lines.length;
          if (args.start_line === undefined && args.end_line === undefined) {
            return { ok: true, path: args.path, content: fullContent, sha256: fullHash, total_lines: totalLines };
          }
          const start = args.start_line ?? 1;
          const requestedEnd = args.end_line ?? totalLines;
          if (totalLines === 0 || start > totalLines) {
            return { ok: true, path: args.path, content: '', sha256: fullHash, start_line: start, end_line: totalLines, total_lines: totalLines, truncated: totalLines > 0 };
          }
          const end = Math.min(totalLines, requestedEnd);
          return {
            ok: true, path: args.path, content: lines.slice(start - 1, end).join('\n'), sha256: fullHash,
            start_line: start, end_line: end, total_lines: totalLines, truncated: start > 1 || end < totalLines,
          };
        }
        case 'search': {
          if (typeof args.query !== 'string' || !args.query || args.query.length > 200) throw new Error('query cần là chuỗi 1–200 ký tự');
          const listing = await this.list(args.path ?? '.');
          const matches: {path: string; line: number; text: string}[] = [];
          for (const name of listing.files) {
            cancelled(signal);
            try {
              const target = path.resolve(this.root, name);
              if (!inside(this.root, target)) continue;
              const text = (this.adapter.read && this.adapter.isDirty?.(target))
                ? await this.readText(target)
                : await this.readDiskText(target);
              const lines = text.split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) if (lines[i].includes(args.query)) {
                matches.push({ path: name, line: i + 1, text: lines[i].slice(0, 500) });
                if (matches.length >= 100) return { ok: true, matches, truncated: true };
              }
            } catch { /* Binary or unavailable files are omitted. */ }
          }
          return { ok: true, matches, truncated: listing.truncated };
        }
        case 'write_file': return await this.write(args, signal);
        case 'edit_file': return await this.edit(args, signal);
        case 'run_command': return await this.run(args, signal);
        default: throw new Error('Công cụ không được hỗ trợ: ' + tool);
      }
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async current(target: string) {
    try {
      const stat = await fs.stat(target);
      if (stat.nlink > 1) throw new Error('Không sửa file có nhiều hardlink');
      if (this.adapter.isDirty?.(target)) throw new Error('File đang có thay đổi chưa lưu. Hãy lưu file rồi yêu cầu agent đọc lại.');
      return await this.readText(target);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  private async commitWrite(
    relPath: string,
    target: string,
    before: string | null,
    after: string,
    expected: string | null,
    verb: 'ghi' | 'sửa',
    signal?: AbortSignal,
  ): Promise<{ ok: true; sha256: string; target: string } | { ok: false; denied: true; error: string }> {
    this.adapter.onPhase?.('awaiting_approval');
    if (!this.adapter.confirmWrite || !await this.adapter.confirmWrite({ path: relPath, target, before, after })) {
      cancelled(signal);
      return { ok: false, denied: true, error: 'Bạn từ chối sửa file' };
    }
    cancelled(signal);
    // The user may edit a document or swap a junction while the diff is open.
    this.ignoreRules = undefined;
    const resolvedTarget = await this.resolve(relPath);
    const fresh = await this.current(resolvedTarget);
    if ((fresh === null ? null : sha256(fresh)) !== expected) {
      throw new Error(`File đã thay đổi trong lúc duyệt; chưa ${verb} gì. Yêu cầu agent đọc lại.`);
    }
    this.adapter.onPhase?.('executing_tool');
    if (this.adapter.write) {
      await this.adapter.write(resolvedTarget, after, expected);
    } else {
      if (before === null) await fs.mkdir(path.dirname(resolvedTarget), { recursive: true });
      await this.resolve(relPath);
      await fs.writeFile(resolvedTarget, after, { encoding: 'utf8', flag: before === null ? 'wx' : 'w' });
    }
    const actual = await this.readText(resolvedTarget);
    return { ok: true, sha256: sha256(actual), target: resolvedTarget };
  }

  private async collectPostEditDiagnostics(target: string, relPath: string): Promise<DiagnosticItem[]> {
    if (!this.adapter.getDiagnostics) return [];
    try {
      const items = await this.adapter.getDiagnostics(target, relPath);
      if (!Array.isArray(items)) return [];
      return items.filter(item => item && typeof item === 'object'
        && typeof item.path === 'string' && typeof item.line === 'number'
        && (item.severity === 'error' || item.severity === 'warning')
        && typeof item.message === 'string' && item.message.trim()).slice(0, MAX_DIAGNOSTICS);
    } catch {
      return [];
    }
  }

  async write(args: ToolArgs, signal?: AbortSignal): Promise<ToolResult> {
    if (typeof args.path !== 'string' || !args.path) throw new Error('path cần là chuỗi đường dẫn tương đối');
    if (typeof args.content !== 'string' || Buffer.byteLength(args.content, 'utf8') > MAX_FILE || args.content.includes('\0')) throw new Error('content cần là văn bản tối đa 200KB');
    if (!Object.hasOwn(args, 'expected_sha256') || !(args.expected_sha256 === null || typeof args.expected_sha256 === 'string' && /^[a-f0-9]{64}$/.test(args.expected_sha256))) throw new Error('Cần expected_sha256 từ read_file; file mới dùng null');
    const target = await this.resolve(args.path);
    if (target === this.root) throw new Error('Không thể ghi vào thư mục workspace');
    const before = await this.current(target);
    const expected = before === null ? null : sha256(before);
    if (args.expected_sha256 !== expected) throw new Error('File đã thay đổi hoặc tồn tại. Đọc lại file để lấy hash mới; chưa ghi gì.');
    const committed = await this.commitWrite(args.path, target, before, args.content, expected, 'ghi', signal);
    if (!committed.ok) return committed;
    const diagnostics = await this.collectPostEditDiagnostics(committed.target, args.path);
    return { ok: true, path: args.path, sha256: committed.sha256, created: before === null, ...(diagnostics.length ? { diagnostics, diagnostics_count: diagnostics.length } : {}) };
  }

  async edit(args: ToolArgs, signal?: AbortSignal): Promise<ToolResult> {
    if (typeof args.path !== 'string' || !args.path) throw new Error('path cần là chuỗi đường dẫn tương đối');
    if (typeof args.old_text !== 'string' || !args.old_text || Buffer.byteLength(args.old_text, 'utf8') > 100000 || args.old_text.includes('\0')) throw new Error('old_text cần là chuỗi văn bản 1–100KB');
    if (typeof args.new_text !== 'string' || Buffer.byteLength(args.new_text, 'utf8') > 100000 || args.new_text.includes('\0')) throw new Error('new_text cần là chuỗi văn bản tối đa 100KB');
    if (typeof args.expected_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(args.expected_sha256)) throw new Error('Cần expected_sha256 từ read_file khi dùng edit_file');
    if (args.replace_all !== undefined && typeof args.replace_all !== 'boolean') throw new Error('replace_all cần là boolean');
    const target = await this.resolve(args.path);
    if (target === this.root) throw new Error('Không thể sửa thư mục workspace');
    const before = await this.current(target);
    if (before === null) throw new Error('File không tồn tại; dùng write_file với expected_sha256: null để tạo file mới.');
    const expected = sha256(before);
    if (args.expected_sha256 !== expected) throw new Error('File đã thay đổi. Đọc lại file để lấy hash mới; chưa sửa gì.');
    let count = 0;
    let firstIndex = -1;
    let cursor = 0;
    while (true) {
      const idx = before.indexOf(args.old_text, cursor);
      if (idx === -1) break;
      if (firstIndex === -1) firstIndex = idx;
      count++;
      cursor = idx + args.old_text.length;
    }
    if (count === 0) {
      const nearby = findNearbyMatch(before, args.old_text);
      return {
        ok: false,
        error: 'Không tìm thấy đoạn old_text chính xác trong file. Hãy kiểm tra khoảng trắng/xuống dòng hoặc xem ngữ cảnh gần khớp bên dưới.',
        path: args.path,
        total_lines: splitLines(before).length,
        current_sha256: expected,
        ...(nearby ? { hint_start_line: nearby.startLine, hint_end_line: nearby.endLine, nearby_snippet: nearby.snippet } : {}),
      };
    }
    if (count > 1 && !args.replace_all) {
      const matchLines: number[] = [];
      let from = 0, lineNo = 1, seen = 0;
      while (matchLines.length < 10) {
        const idx = before.indexOf(args.old_text, from);
        if (idx === -1) break;
        for (let k = seen; k < idx; k++) if (before.charCodeAt(k) === 10) lineNo++;
        seen = idx;
        matchLines.push(lineNo);
        from = idx + args.old_text.length;
      }
      return {
        ok: false,
        error: `Đoạn old_text xuất hiện ${count} lần trong file (dòng: ${matchLines.join(', ')}${count > matchLines.length ? ', ...' : ''}). Hãy cung cấp thêm ngữ cảnh để khớp duy nhất hoặc đặt replace_all: true.`,
        path: args.path,
        total_lines: splitLines(before).length,
        match_lines: matchLines,
      };
    }
    const after = args.replace_all
      ? before.split(args.old_text).join(args.new_text)
      : before.slice(0, firstIndex) + args.new_text + before.slice(firstIndex + args.old_text.length);
    if (Buffer.byteLength(after, 'utf8') > MAX_FILE || after.includes('\0')) throw new Error('Nội dung sau khi sửa vượt quá 200KB hoặc không hợp lệ');
    const committed = await this.commitWrite(args.path, target, before, after, expected, 'sửa', signal);
    if (!committed.ok) return committed;
    const diagnostics = await this.collectPostEditDiagnostics(committed.target, args.path);
    return { ok: true, path: args.path, sha256: committed.sha256, replacements: args.replace_all ? count : 1, ...(diagnostics.length ? { diagnostics, diagnostics_count: diagnostics.length } : {}) };
  }

  async run(args: ToolArgs, signal?: AbortSignal): Promise<ToolResult> {
    if (typeof args.command !== 'string' || !args.command.trim() || args.command.length > 6000 || args.command.includes('\0')) throw new Error('command không hợp lệ');
    const cwd = await this.resolve(args.cwd ?? '.', { directory: true });
    const timeout = args.timeout_seconds ?? 60;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 1 || timeout > 300) throw new Error('timeout_seconds cần từ 1 đến 300');
    this.adapter.onPhase?.('awaiting_approval');
    if (!this.adapter.confirmCommand || !await this.adapter.confirmCommand({ command: args.command, cwd, timeout })) {
      cancelled(signal);
      return { ok: false, denied: true, error: 'Bạn từ chối chạy lệnh' };
    }
    cancelled(signal);
    await this.resolve(args.cwd ?? '.', { directory: true });
    this.adapter.onPhase?.('executing_tool');
    return runCommand(args.command, cwd, timeout, signal, this.adapter.onOutput);
  }
}

export function runCommand(command: string, cwd: string, timeout: number, signal?: AbortSignal, onOutput?: (text: string) => void): Promise<ToolResult> {
  return new Promise(resolve => {
    const child = process.platform === 'win32'
      ? spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' + command], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', truncated = false, timedOut = false, wasCancelled = false, settled = false;
    const collect = (data: Buffer) => {
      const text = data.toString('utf8');
      if (output.length < 24000) {
        const part = text.slice(0, 24000 - output.length);
        output += part;
        onOutput?.(part);
      }
      if (output.length >= 24000) truncated = true;
    };
    const stop = () => {
      if (!child.pid || settled) return;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    };
    const abort = () => { wasCancelled = true; stop(); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout * 1000);
    signal?.addEventListener('abort', abort, { once: true });
    const finish = (result: {exit_code: number | null; error?: string}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ ok: result.exit_code === 0 && !timedOut && !wasCancelled && !result.error, ...result, output, truncated, timed_out: timedOut, cancelled: wasCancelled });
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', error => finish({ exit_code: null, error: error.message }));
    child.on('close', code => finish({ exit_code: code }));
    if (signal?.aborted) abort();
  });
}

export { sha256, inside };
