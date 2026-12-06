import * as crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { Settings } from './config';
import { AttachmentStore } from './attachments';
import {
  type Action,
  MODE_RANK,
  buildModeUpgradePrompt,
  buildSystemPrompt,
  extractPartialFinalMessage,
  extractThought,
  formatRepairHint,
  looksLikeProtocolAttempt,
  parseAction,
} from './protocol';
import type { SessionEvent, SessionRecord } from './store';
import {
  AUTO_COMPACT_TURNS,
  COMPACT_CHAR_THRESHOLD,
  COMPACT_EVENT_THRESHOLD,
  KEEP_RECENT_EVENTS,
  compactEvents,
  selectEventsWithCompaction,
} from './compaction';

const SNAPSHOT_JS_PATH = path.resolve(__dirname, '../../media/browser_dom.js');
const SNAPSHOT_JS = fsSync.readFileSync(SNAPSHOT_JS_PATH, 'utf8');

const COMPOSER_ATTACH_SCAN_JS = `({ sel, mode }) => {
  const roots = [];
  const addRoot = el => { if (el && !roots.includes(el)) roots.push(el); };
  const overlay = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
  if (overlay) {
    addRoot(overlay.closest('form') || overlay.parentElement?.parentElement?.parentElement || overlay.parentElement);
  }
  const textarea = document.querySelector(sel) || document.querySelector('textarea');
  if (textarea) {
    const form = textarea.closest('form');
    if (form) addRoot(form);
    let cur = textarea.parentElement;
    for (let i = 0; i < 4 && cur; i++, cur = cur.parentElement) addRoot(cur);
  }
  const isBubble = e => Boolean(
    e.closest('[class*="chat-user-bubble"], [class*="group/msg"], [class*="hatch-chat-groupable-bubble"], [data-message-role]')
  );
  const vis = e => {
    const st = getComputedStyle(e);
    return st.display !== 'none' && st.visibility !== 'hidden' && e.getClientRects().length > 0;
  };
  if (mode === 'prepare') {
    const removeBtns = new Set();
    for (const r of roots) {
      for (const b of r.querySelectorAll('button')) {
        const label = (b.getAttribute('aria-label') || '').trim();
        if (/remove\\s*attachment|移除附件|删除附件|xóa tệp/i.test(label) && !isBubble(b)) removeBtns.add(b);
      }
    }
    for (const b of removeBtns) { try { b.click(); } catch {} }
    let targetInput = null;
    for (const r of roots) {
      const cand = r.querySelector('input[type="file"]');
      if (cand instanceof HTMLInputElement) { targetInput = cand; break; }
    }
    if (!targetInput) {
      const fallback = document.querySelector('input[type="file"]');
      if (fallback instanceof HTMLInputElement) targetInput = fallback;
    }
    for (const el of document.querySelectorAll('input[type="file"][data-bridge-file-input="1"]')) {
      el.removeAttribute('data-bridge-file-input');
    }
    if (!targetInput) return { found: false };
    try { targetInput.value = ''; } catch {}
    targetInput.setAttribute('data-bridge-file-input', '1');
    return { found: true };
  }
  const seenChips = new Set();
  for (const r of roots) {
    for (const b of r.querySelectorAll('button')) {
      const label = (b.getAttribute('aria-label') || '').trim();
      if (/remove\\s*attachment|移除附件|删除附件|xóa tệp/i.test(label) && !isBubble(b) && vis(b)) seenChips.add(b);
    }
  }
  const inp = document.querySelector('input[type="file"][data-bridge-file-input="1"]');
  return {
    chips: seenChips.size,
    inputCount: inp?.files?.length ?? 0,
    isMuseComposer: Boolean(overlay),
  };
}`;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      val => { signal.removeEventListener('abort', onAbort); resolve(val); },
      err => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

export class BrowserReplyError extends Error {
  readonly rawReply: string;
  constructor(raw: string) {
    super('Muse cần trả đúng một đối tượng JSON theo giao thức agent');
    this.rawReply = raw.slice(0, 12000);
  }
}

export class DeliveryUnknown extends Error {
  readonly state = 'needs_reconciliation';
}

const CJK_CHARS_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
const QUOTA_EXHAUSTED_RE = /weekly limit reached|usage limit reached|out of credits|insufficient credits|limit reached|hết lượt|đạt giới hạn|额度已用完|额度不足/i;
const SERVICE_BUSY_RE = /service is temporarily unavailable|temporarily busy|high demand|please try again later|too many requests|rate limit exceeded|something went wrong.{0,40}try again|服务繁忙|系统繁忙|请稍后重试/i;

export interface QuotaParseResult {
  found: boolean;
  raw: string;
  plan?: string;
  weekly_reset?: string;
  weekly_used_pct?: number;
  extra_used_pct?: number;
  extra_left?: string;
  extra_expires?: string;
}

export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  const cjk = (text.match(CJK_CHARS_RE) || []).length;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

export function parseQuotaText(txt: string): QuotaParseResult {
  const normalized = (txt || '').normalize('NFKC');
  let lines = normalized.split(/\r?\n/).map(ln => ln.trim()).filter(Boolean);
  const startIdx = lines.findIndex(ln => ['usage', '用量', '使用量', 'mức sử dụng'].includes(ln.toLowerCase()));
  if (startIdx !== -1) lines = lines.slice(startIdx + 1);
  const endIdx = lines.findIndex(ln => ['language', '语言', '語言', 'ngôn ngữ'].includes(ln.toLowerCase()));
  if (endIdx !== -1) lines = lines.slice(0, endIdx);

  const out: QuotaParseResult = { found: false, raw: lines.slice(0, 40).join('\n') };
  for (const ln of lines) {
    if (/^.{1,60}?(?:\s+plan|計劃|计划|方案|gói)$/i.test(ln)) {
      out.plan = ln;
      break;
    }
  }
  const text = lines.join('\n');
  const reset = text.match(/Weekly limit resets? on ([^\n]+)/i)
    || text.match(/(?:每(?:週|周|星期)|週|周)(?:上限|限額|限额|額度|额度)(?:會|会|將|将)?(?:於|于|在)\s*([^\n]+?)\s*(?:重設|重置)/);
  if (reset) out.weekly_reset = reset[1].trim();

  const extraIdx = lines.findIndex(ln => /^(?:(?:Additional|Extra)\s+tokens|(?:額外|额外)(?:的)?(?:符元|符記|代幣|代币|令牌|憑證|凭证|tokens))/i.test(ln));
  const extraAt = extraIdx === -1 ? lines.length : extraIdx;

  const parsePct = (line: string): number | undefined => {
    const m = line.match(/(\d+(?:\.\d+)?)\s*%\s*(?:used\b|已(?:使)?用)/i)
      || line.match(/已(?:使)?用\s*(\d+(?:\.\d+)?)\s*%/);
    if (!m) return undefined;
    const val = Number.parseFloat(m[1]);
    if (!Number.isFinite(val) || val < 0 || val > 100) return undefined;
    return val;
  };

  for (const ln of lines.slice(0, extraAt)) {
    const pct = parsePct(ln);
    if (pct !== undefined) {
      out.weekly_used_pct = pct;
      break;
    }
  }
  for (const ln of lines.slice(extraAt)) {
    const pct = parsePct(ln);
    if (pct !== undefined) {
      out.extra_used_pct = pct;
      const left = ln.match(/\(([^)]+)\)/);
      if (left) out.extra_left = left[1].trim();
      break;
    }
  }
  if (/Never expires|永不過期|永不过期/i.test(text)) {
    out.extra_expires = 'never';
  }
  out.found = out.weekly_used_pct !== undefined;
  return out;
}

export function detectMuseServiceIssue(text: string): { kind: 'quota_exceeded' | 'service_busy'; message: string } | null {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 600 || clean.includes('```')) return null;
  if (QUOTA_EXHAUSTED_RE.test(clean)) {
    return {
      kind: 'quota_exceeded',
      message: 'Tài khoản Muse đã chạm giới hạn sử dụng (quota). Kiểm tra Hạn mức trong Cấu hình hoặc chờ reset.',
    };
  }
  if (SERVICE_BUSY_RE.test(clean)) {
    return {
      kind: 'service_busy',
      message: 'Hệ thống Muse đang tạm bận hoặc quá tải. Vui lòng thử lại sau giây lát.',
    };
  }
  return null;
}

function xmlAttr(value: unknown): string {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\n/g, ' ');
}

function formatEvent(event: SessionEvent, truncate = false, includeProjectInstructions = true): string {
  const role = event.role;
  const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data)
    ? (event.data as Record<string, unknown>)
    : {};

  if (role === 'user') {
    const parts: string[] = [];
    if (includeProjectInstructions && data.project_instructions) {
      let instr = String(data.project_instructions).trim();
      if (truncate && instr.length > 2500) instr = instr.slice(0, 2500) + '\n[truncated]';
      if (instr) parts.push(`<project_instructions>\n${instr}\n</project_instructions>`);
    }
    if (data.environment) parts.push(`<environment>${data.environment}</environment>`);
    const attrs: string[] = [];
    if (data.mode) attrs.push(`mode="${xmlAttr(data.mode)}"`);
    if (data.active_file) attrs.push(`active_file="${xmlAttr(data.active_file)}"`);
    const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
    parts.push(`<user_request${attrStr}>\n${String(data.prompt ?? '')}\n</user_request>`);

    const sel = data.selection as Record<string, unknown> | undefined;
    if (sel && typeof sel === 'object' && sel.text) {
      parts.push(`<selection path="${xmlAttr(sel.path ?? '')}" lines="${sel.start_line ?? ''}-${sel.end_line ?? ''}">\n${sel.text}\n</selection>`);
    }
    if (Array.isArray(data.diagnostics) && data.diagnostics.length) {
      const lines = data.diagnostics.map((d: Record<string, unknown>) =>
        `- ${d.path ?? ''}:${d.line ?? ''} [${d.severity ?? 'error'}] ${d.message ?? ''}`,
      );
      parts.push(`<diagnostics>\n${lines.join('\n')}\n</diagnostics>`);
    }
    if (Array.isArray(data.attached_files)) {
      for (const item of data.attached_files as Array<Record<string, unknown>>) {
        if (item && typeof item === 'object' && item.path) {
          let content = String(item.content ?? '');
          if (truncate && content.length > 12000) content = content.slice(0, 12000) + '\n[truncated]';
          parts.push(`<attached_file path="${xmlAttr(item.path)}">\n${content}\n</attached_file>`);
        }
      }
    }
    if (Array.isArray(data.attached_images) && data.attached_images.length) {
      const desc = (data.attached_images as Array<Record<string, unknown>>)
        .map(img => `${String(img.name || 'image')} (${String(img.mime || 'image')})`)
        .join(', ');
      parts.push(`<attached_images count="${data.attached_images.length}">${desc}</attached_images>`);
    }
    if (Array.isArray(data.workspace_files) && data.workspace_files.length) {
      const listed = data.workspace_files.slice(0, 80).map(String).filter(Boolean);
      if (listed.length) parts.push(`<workspace_files>\n${listed.join('\n')}\n</workspace_files>`);
    }
    return parts.join('\n');
  }

  if (role === 'tool') {
    const tool = String(data.tool ?? 'tool');
    const ok = data.ok ? 'true' : 'false';
    const attrs = [`tool="${xmlAttr(tool)}"`, `ok="${ok}"`];
    for (const key of ['path', 'sha256', 'current_sha256', 'exit_code', 'replacements', 'start_line', 'end_line', 'total_lines', 'diagnostics_count']) {
      if (data[key] !== undefined && data[key] !== null) attrs.push(`${key}="${xmlAttr(data[key])}"`);
    }
    for (const flag of ['denied', 'timed_out', 'cancelled', 'truncated', 'created']) {
      if (data[flag]) attrs.push(`${flag}="true"`);
    }
    const bodyParts: string[] = [];
    if (data.error) bodyParts.push(`Error: ${data.error}`);
    for (const key of ['content', 'output']) {
      const val = data[key];
      if (typeof val === 'string' && val) {
        bodyParts.push(truncate && val.length > 12000 ? val.slice(0, 12000) + '\n[truncated]' : val);
      }
    }
    if (Array.isArray(data.files)) bodyParts.push(data.files.map(String).join('\n'));
    if (Array.isArray(data.matches)) {
      bodyParts.push(data.matches.map((m: Record<string, unknown>) => `${m.path}:${m.line}: ${m.text}`).join('\n'));
    }
    if (Array.isArray(data.match_lines) && data.match_lines.length) {
      bodyParts.push(`Matched lines: ${data.match_lines.join(', ')}`);
    }
    if (typeof data.nearby_snippet === 'string' && data.nearby_snippet) {
      const snippet = truncate && data.nearby_snippet.length > 2000 ? data.nearby_snippet.slice(0, 2000) + '\n[truncated]' : data.nearby_snippet;
      bodyParts.push(`[Nearby context lines ${data.hint_start_line ?? '?'}-${data.hint_end_line ?? '?'}]:\n${snippet}`);
    }
    if (Array.isArray(data.diagnostics) && data.diagnostics.length) {
      const diagLines = (data.diagnostics as Array<Record<string, unknown>>).slice(0, 15).map(d =>
        `- ${d.path ?? data.path ?? ''}:${d.line ?? ''} [${d.severity ?? 'error'}] ${d.message ?? ''}${d.source ? ` (${d.source})` : ''}`,
      );
      bodyParts.push(`[Post-edit diagnostics (${data.diagnostics.length})]:\n${diagLines.join('\n')}`);
    }
    const body = bodyParts.join('\n').trim();
    return body ? `<tool_result ${attrs.join(' ')}>\n${body}\n</tool_result>` : `<tool_result ${attrs.join(' ')} />`;
  }

  if (role === 'assistant') {
    const kind = data.type;
    if (kind === 'tool') {
      const args = { ...((data.args as Record<string, unknown>) || {}) };
      if (truncate && typeof args.content === 'string' && args.content.length > 12000) {
        args.content = '[omitted; read_file before editing again]';
      }
      return `<assistant_action tool="${xmlAttr(data.tool ?? '')}">${JSON.stringify(args)}</assistant_action>`;
    }
    if (kind === 'tools') {
      return `<assistant_actions>${JSON.stringify(data.calls || [])}</assistant_actions>`;
    }
    return `<assistant_reply>${String(data.message ?? '')}</assistant_reply>`;
  }

  if (role === 'system' && data.message) {
    return `<system_note>${String(data.message)}</system_note>`;
  }
  return '';
}

export function contextPayload(history: SessionEvent[], cursor = 0, bootstrap = true): string {
  let selected = !bootstrap
    ? history.filter((event, index) => (event.id ?? index + 1) > cursor)
    : history.slice(-30);
  if (!bootstrap) {
    selected = selected.filter(ev => ev.role !== 'assistant');
  } else {
    const goals = history.filter(ev => ev.role === 'user');
    if (goals.length && !selected.includes(goals[goals.length - 1])) {
      selected = [goals[goals.length - 1], ...selected];
    }
  }

  const render = (items: SessionEvent[], truncate: boolean) =>
    items.map(ev => formatEvent(ev, truncate, bootstrap)).filter(Boolean).join('\n');

  let encoded = render(selected, false);

  if (bootstrap) {
    const plan = selectEventsWithCompaction(history, {
      eventThreshold: COMPACT_EVENT_THRESHOLD,
      charThreshold: COMPACT_CHAR_THRESHOLD,
      renderedLength: history.length > 6 ? encoded.length : undefined,
    });
    if (plan.compactedCount > 0) {
      const instrBlock = (truncate: boolean): string => {
        if (!plan.projectInstructions) return '';
        const instr = truncate && plan.projectInstructions.length > 2500
          ? plan.projectInstructions.slice(0, 2500) + '\n[truncated]'
          : plan.projectInstructions;
        return `<project_instructions>\n${instr}\n</project_instructions>`;
      };
      const renderCompacted = (items: SessionEvent[], truncate: boolean) =>
        [instrBlock(truncate), plan.compactedBlock, render(items, truncate)].filter(Boolean).join('\n');
      const recent = [...plan.recentEvents];
      encoded = renderCompacted(recent, false);
      if (encoded.length > 80000) {
        encoded = renderCompacted(recent, true);
        const lastUser = [...recent].reverse().find(ev => ev.role === 'user');
        while (encoded.length > 80000 && recent.length > 1) {
          const idx = recent.findIndex((ev, i) => i < recent.length - 1 && ev !== lastUser);
          if (idx === -1) break;
          recent.splice(idx, 1);
          encoded = renderCompacted(recent, true);
        }
      }
      if (encoded.length > 100000) throw new Error('Context vượt giới hạn; thu nhỏ yêu cầu');
      return encoded;
    }
  }

  if (encoded.length > 80000) {
    const items = [...selected];
    encoded = render(items, true);
    while (encoded.length > 80000 && items.length > 1) {
      items.shift();
      encoded = render(items, true);
    }
  }
  if (encoded.length > 100000) throw new Error('Context vượt giới hạn; thu nhỏ yêu cầu');
  return encoded;
}

export class DemoProvider {
  private readonly filename: string;
  private readonly content: string;
  private readonly command: string;

  constructor(language = 'javascript') {
    const examples: Record<string, [string, string, string]> = {
      javascript: ['muse-agent-demo.js', 'console.log("Muse Agent demo: file + terminal OK");\n', 'node muse-agent-demo.js'],
      python: ['muse-agent-demo.py', 'print("Muse Agent demo: file + terminal OK")\n', 'python muse-agent-demo.py'],
      typescript: ['muse-agent-demo.ts', 'const message: string = "Muse Agent demo: file + terminal OK";\nconsole.log(message);\n', 'node --experimental-strip-types muse-agent-demo.ts'],
    };
    [this.filename, this.content, this.command] = examples[language] || examples.javascript;
  }

  async generate(history: SessionEvent[], step: number): Promise<Action> {
    await new Promise(resolve => setTimeout(resolve, 150));
    const results = history.filter(ev => ev.role === 'tool').map(ev => ev.data as Record<string, unknown>);
    if (step > 0 && results.length && !results[results.length - 1].ok) {
      return { type: 'final', message: 'Demo đã dừng vì công cụ bị từ chối hoặc gặp lỗi. Không thực hiện thêm thay đổi.', tool: null, args: {}, calls: null, protocol_version: 2, request_id: null };
    }
    if (step === 0) {
      return { type: 'tool', message: 'Demo: kiểm tra danh sách file.', tool: 'list_files', args: { path: '.' }, calls: null, protocol_version: 2, request_id: null };
    }
    if (step === 1) {
      return { type: 'tool', message: `Demo: tạo file ${this.filename} để thử sửa code.`, tool: 'write_file', args: { path: this.filename, content: this.content, expected_sha256: null }, calls: null, protocol_version: 2, request_id: null };
    }
    if (step === 2) {
      return { type: 'tool', message: `Demo: chạy ${this.filename} bằng runtime tương ứng.`, tool: 'run_command', args: { command: this.command, cwd: '.', timeout_seconds: 30 }, calls: null, protocol_version: 2, request_id: null };
    }
    return { type: 'final', message: `Demo hoàn tất: đã tạo ${this.filename} và chạy thành công. Đây là kịch bản kiểm thử cố định; hãy chuyển sang Browser để dùng Muse thật.`, tool: null, args: {}, calls: null, protocol_version: 2, request_id: null };
  }
}

interface LaunchCandidate {
  label: string;
  channel?: string;
  executablePath?: string;
}

function findPlaywrightChromiumExecutable(): string | undefined {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright')
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
        : path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter(Boolean) as string[];
  for (const root of roots) {
    if (!fsSync.existsSync(root)) continue;
    try {
      const entries = fsSync.readdirSync(root).filter(n => n.startsWith('chromium-')).sort().reverse();
      for (const dir of entries) {
        const candidates = process.platform === 'win32'
          ? [path.join(root, dir, 'chrome-win', 'chrome.exe'), path.join(root, dir, 'chrome-win64', 'chrome.exe')]
          : process.platform === 'darwin'
            ? [path.join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'), path.join(root, dir, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')]
            : [path.join(root, dir, 'chrome-linux', 'chrome'), path.join(root, dir, 'chrome-linux64', 'chrome')];
        for (const exe of candidates) {
          if (fsSync.existsSync(exe)) return exe;
        }
      }
    } catch { /* ignore unreadable cache */ }
  }
  return undefined;
}

function browserCandidates(): LaunchCandidate[] {
  const list: LaunchCandidate[] = [];
  const custom = process.env.MUSE_BROWSER_EXECUTABLE?.trim();
  if (custom && fsSync.existsSync(custom)) {
    list.push({ label: 'custom', executablePath: custom });
  }
  if (process.platform === 'win32') {
    list.push({ label: 'Chrome', channel: 'chrome' }, { label: 'Edge', channel: 'msedge' });
  } else if (process.platform === 'darwin') {
    list.push({ label: 'Chrome', channel: 'chrome' }, { label: 'Edge', channel: 'msedge' });
    for (const exe of [
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]) {
      if (fsSync.existsSync(exe)) list.push({ label: path.basename(exe), executablePath: exe });
    }
  } else {
    list.push({ label: 'Chrome', channel: 'chrome' }, { label: 'Edge', channel: 'msedge' });
    for (const exe of [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    ]) {
      if (fsSync.existsSync(exe)) list.push({ label: path.basename(exe), executablePath: exe });
    }
  }
  const pwExe = findPlaywrightChromiumExecutable();
  if (pwExe) list.push({ label: 'Playwright Chromium', executablePath: pwExe });
  return list;
}

export class BrowserProvider {
  readonly settings: Settings;
  readonly attachments: AttachmentStore;
  context: BrowserContext | null = null;
  page: Page | null = null;
  busy = false;
  cursor = 0;
  bootstrap = true;
  private turnsInThread = 0;
  promptMode: string | null = null;
  metrics: Array<Record<string, unknown>> = [];
  sessionInfo: Record<string, unknown> | null = null;
  lastQuota: Record<string, unknown> | null = null;
  private lastSessionCheck = 0;
  private sessionCheckOrigin: string | null = null;
  private launchedHeadless = false;
  private openPromise: Promise<{ opened: boolean; headless?: boolean; message: string }> | null = null;
  private lockPromise: Promise<void> = Promise.resolve();

  constructor(settings: Settings) {
    this.settings = settings;
    this.attachments = new AttachmentStore(settings.dataDir);
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lockPromise;
    let release!: () => void;
    this.lockPromise = new Promise<void>(r => { release = r; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async open(target?: string, force = false): Promise<{ opened: boolean; headless?: boolean; message: string }> {
    while (this.openPromise) {
      const res = await this.openPromise;
      if (!target && !force) return res;
    }
    const promise = this._openImpl(target, force).finally(() => {
      if (this.openPromise === promise) this.openPromise = null;
    });
    this.openPromise = promise;
    return promise;
  }

  private async _openImpl(target?: string, force = false): Promise<{ opened: boolean; headless?: boolean; message: string }> {
    const config = this.settings.browser;
    if (!config.url) throw new Error('Chưa cấu hình URL Muse. Mở Cấu hình Muse trong extension.');

    if (this.context) {
      try {
        this.context.pages();
      } catch {
        await this.close();
      }
    }

    if (!this.context) {
      const profileDir = path.join(this.settings.dataDir, 'browser-profile');
      const headless = Boolean(config.headless) || process.env.MUSE_TEST_HEADLESS === '1';
      const candidates = browserCandidates();
      let lastErr: unknown;
      for (const cand of candidates) {
        try {
          this.context = await chromium.launchPersistentContext(profileDir, {
            headless,
            viewport: { width: 1280, height: 820 },
            args: ['--window-position=80,60', '--window-size=1280,820'],
            ...(cand.channel ? { channel: cand.channel } : {}),
            ...(cand.executablePath ? { executablePath: cand.executablePath } : {}),
          });
          this.launchedHeadless = headless;
          break;
        } catch (err) {
          lastErr = err;
          const detail = String(err).toLowerCase();
          if (['singleton', 'already in use', 'profile is in use', 'existing browser session'].some(t => detail.includes(t))) {
            throw new Error('Profile trình duyệt Muse đang bị tiến trình Chromium khác giữ. Hãy đóng cửa sổ Chromium cũ rồi bấm Mở Muse lại.');
          }
        }
      }
      if (!this.context) {
        const hint = process.platform === 'darwin'
          ? 'Cài Google Chrome hoặc Microsoft Edge trên macOS rồi thử lại.'
          : process.platform === 'win32'
            ? 'Cài Google Chrome hoặc kiểm tra Microsoft Edge trên Windows rồi thử lại.'
            : 'Cài google-chrome hoặc chromium (hoặc cấu hình MUSE_BROWSER_EXECUTABLE) rồi thử lại.';
        throw new Error(`Không tìm thấy trình duyệt Chrome/Edge/Chromium trên máy. ${hint}${lastErr ? ` (${String(lastErr).slice(0, 160)})` : ''}`);
      }
      this.context.on('close', () => {
        this.context = null;
        this.page = null;
        this.launchedHeadless = false;
        this.lastSessionCheck = 0;
        this.sessionCheckOrigin = null;
        this.sessionInfo = null;
        this.lastQuota = null;
        this.turnsInThread = 0;
      });
    }

    if (!this.page || this.page.isClosed()) {
      const pages = this.context.pages().filter(p => !p.isClosed());
      this.page = pages[0] || await this.context.newPage();
    }

    const desired = target || config.url;
    const current = (this.page.url() || '').trim();
    if (force || !current || current === 'about:blank' || (target && current !== target)) {
      await this.page.goto(desired, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
    await this._raiseWindow(false);
    if (this.launchedHeadless) {
      return {
        opened: true,
        headless: true,
        message: 'Chromium Muse đang chạy nền (Headless). Để mở cửa sổ đăng nhập lại, hãy bỏ chọn "Chạy nền (Headless)" trong Cấu hình rồi bấm Lưu.',
      };
    }
    return { opened: true, message: 'Đăng nhập Muse thủ công trong cửa sổ Chromium. Không đóng cửa sổ này khi chạy agent.' };
  }

  private async _raiseWindow(forceToggle = false): Promise<void> {
    if (this.launchedHeadless || !this.page || this.page.isClosed()) return;
    if (this.context) {
      try {
        const cdp = await this.context.newCDPSession(this.page);
        try {
          const win = await cdp.send('Browser.getWindowForTarget') as { windowId: number };
          let bounds: { left?: number; top?: number; width?: number; height?: number; windowState?: string } = {};
          try {
            const res = await cdp.send('Browser.getWindowBounds', { windowId: win.windowId }) as { bounds?: typeof bounds };
            bounds = res?.bounds || {};
          } catch { /* ignore */ }
          // Only toggle minimize->normal on Windows when explicitly focusing an already-normal window;
          // on Linux/WSLg this races with RDP RAIL and can leave the window minimized.
          if (forceToggle && process.platform === 'win32' && bounds.windowState === 'normal') {
            try {
              await cdp.send('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'minimized' } });
              await sleep(80);
            } catch { /* ignore */ }
          }
          await cdp.send('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } });
          if (
            (typeof bounds.left === 'number' && bounds.left < -200)
            || (typeof bounds.top === 'number' && bounds.top < -200)
            || (typeof bounds.width === 'number' && bounds.width < 200)
            || (typeof bounds.height === 'number' && bounds.height < 200)
          ) {
            await cdp.send('Browser.setWindowBounds', {
              windowId: win.windowId,
              bounds: { left: 80, top: 60, width: 1280, height: 820, windowState: 'normal' },
            });
          }
        } finally {
          await cdp.detach();
        }
      } catch { /* CDP resize is best-effort */ }
    }
    try { await this.page.bringToFront(); } catch { /* ignore */ }
    if (typeof this.page.evaluate === 'function') {
      try { await this.page.evaluate(() => { try { window.focus(); } catch { /* ignore */ } }); } catch { /* ignore */ }
    }
    if (process.platform === 'linux' && process.env.DISPLAY) {
      this._raiseLinuxX11Window(path.join(this.settings.dataDir, 'browser-profile'));
    }
  }

  private _raiseLinuxX11Window(profileDir: string): void {
    const py = [
      'import ctypes, os, sys',
      'needle = sys.argv[1].encode("utf-8", "ignore")',
      'dpy_name = (os.environ.get("DISPLAY") or ":0").encode()',
      'x11 = ctypes.CDLL("libX11.so.6")',
      'x11.XOpenDisplay.argtypes = [ctypes.c_char_p]; x11.XOpenDisplay.restype = ctypes.c_void_p',
      'x11.XCloseDisplay.argtypes = [ctypes.c_void_p]',
      'x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]; x11.XDefaultRootWindow.restype = ctypes.c_ulong',
      'x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]; x11.XInternAtom.restype = ctypes.c_ulong',
      'x11.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]',
      'x11.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p)]',
      'x11.XMapRaised.argtypes = [ctypes.c_void_p, ctypes.c_ulong]',
      'x11.XFlush.argtypes = [ctypes.c_void_p]',
      'class XCM(ctypes.Structure):',
      '  _fields_ = [("type",ctypes.c_int),("serial",ctypes.c_ulong),("send_event",ctypes.c_int),("display",ctypes.c_void_p),("window",ctypes.c_ulong),("message_type",ctypes.c_ulong),("format",ctypes.c_int),("data",ctypes.c_long*5)]',
      'x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.POINTER(XCM)]',
      'dpy = x11.XOpenDisplay(dpy_name)',
      'if not dpy: sys.exit(0)',
      'root = x11.XDefaultRootWindow(dpy)',
      'wm_class = x11.XInternAtom(dpy, b"WM_CLASS", 1)',
      'net_active = x11.XInternAtom(dpy, b"_NET_ACTIVE_WINDOW", 0)',
      'def walk(win, depth=0):',
      '  if depth > 3: return None',
      '  at, af, ni, ba, pr = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong(), ctypes.c_void_p()',
      '  if wm_class and x11.XGetWindowProperty(dpy, win, wm_class, 0, 128, 0, 0, ctypes.byref(at), ctypes.byref(af), ctypes.byref(ni), ctypes.byref(ba), ctypes.byref(pr)) == 0 and pr.value and ni.value:',
      '    if needle in ctypes.string_at(pr.value, ni.value): return win',
      '  rr, prt, ch, n = ctypes.c_ulong(), ctypes.c_ulong(), ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()',
      '  if x11.XQueryTree(dpy, win, ctypes.byref(rr), ctypes.byref(prt), ctypes.byref(ch), ctypes.byref(n)):',
      '    for i in range(n.value):',
      '      found = walk(ch[i], depth + 1)',
      '      if found: return found',
      '  return None',
      'target = walk(root)',
      'if target:',
      '  x11.XMapRaised(dpy, target)',
      '  ev = XCM(); ev.type = 33; ev.window = target; ev.message_type = net_active; ev.format = 32; ev.data[0] = 2',
      '  x11.XSendEvent(dpy, root, 0, (1<<20)|(1<<19), ctypes.byref(ev))',
      '  x11.XFlush(dpy)',
      'x11.XCloseDisplay(dpy)',
    ].join('\n');
    try {
      execFile('python3', ['-c', py, profileDir], { timeout: 1500, windowsHide: true }, () => {});
    } catch { /* best-effort */ }
  }

  async focus(): Promise<{ opened: boolean; focused: boolean; headless?: boolean; message: string }> {
    if (this.launchedHeadless) {
      return {
        opened: Boolean(this.context),
        focused: false,
        headless: true,
        message: 'Muse đang chạy nền (Headless). Bỏ chọn "Chạy nền (Headless)" trong Cấu hình và bấm Lưu để hiện cửa sổ trình duyệt.',
      };
    }
    if (this.page && !this.page.isClosed()) {
      await this._raiseWindow(true);
      return { opened: true, focused: true, message: 'Đã đưa cửa sổ trình duyệt Muse lên trên.' };
    }
    if (this.busy) {
      throw new Error('Browser đang chạy tác vụ nhưng không có cửa sổ mở để hiển thị.');
    }
    const res = await this.open();
    return { ...res, focused: true };
  }

  async beginRun(session?: SessionRecord | null): Promise<void> {
    if (this.busy) throw new Error('Muse đang xử lý một tác vụ khác. Chờ tác vụ đó hoàn tất.');
    if (!this.settings.browser.response_selector) {
      throw new Error('Cần cấu hình CSS selector chỉ chọn các câu trả lời của Muse trước khi chạy Browser.');
    }
    this.busy = true;
    try {
      const saved = session?.browser_url;
      let usable = false;
      let target = this.settings.browser.url;
      if (saved && saved !== this.settings.browser.url) {
        try {
          const base = new URL(this.settings.browser.url);
          const sUrl = new URL(saved);
          usable = sUrl.host === base.host && sUrl.protocol === base.protocol;
          if (usable) target = saved;
        } catch {
          usable = false;
        }
      }
      const hadPage = Boolean(this.page && !this.page.isClosed());
      await this.open(target, Boolean(hadPage && !usable));
      usable = usable && this.page?.url() === saved;
      this.cursor = usable ? (session?.context_cursor ?? 0) : 0;
      this.bootstrap = !usable;
      if (this.bootstrap) this.turnsInThread = 0;
      this.promptMode = usable ? (session?.prompt_mode ?? 'chat') : null;
      try {
        await this.checkSession(true, { force: false });
      } catch (err) {
        if (err instanceof Error && /hết hạn|đăng nhập/i.test(err.message)) throw err;
      }
    } catch (err) {
      this.busy = false;
      throw err;
    }
  }

  async endRun(cancelled = false): Promise<void> {
    try {
      if (cancelled && this.page && !this.page.isClosed()) {
        await this.page.close();
      }
    } catch {
      /* ignore close errors */
    } finally {
      if (cancelled) this.page = null;
      this.busy = false;
    }
  }

  async probe(): Promise<{ counts: Record<string, number | null>; message: string }> {
    if (this.busy) throw new Error('Không kiểm tra selector trong lúc agent đang chạy');
    await this.open();
    const config = this.settings.browser;
    const result: Record<string, number | null> = {};
    for (const name of ['input_selector', 'send_selector', 'response_selector', 'stop_selector'] as const) {
      const sel = config[name];
      result[name] = sel ? await this.page!.locator(sel).count() : null;
    }
    return {
      counts: result,
      message: 'input/send cần chọn đúng một phần tử đang dùng; response chỉ chọn câu trả lời của Muse. 0 response trước lần chat đầu có thể là bình thường.',
    };
  }

  async checkSession(
    wakeVm = true,
    options: { force?: boolean; progress?: (event: Record<string, unknown>) => void; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const { force = false, progress, signal } = options;
    checkAborted(signal);
    if (!this.page || this.page.isClosed() || typeof this.page.evaluate !== 'function') {
      return { supported: false, ok: false, reason: 'no_page' };
    }
    const url = (this.page.url() || '').trim();
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return { supported: false, ok: false, reason: 'unsupported_url' };
    }
    const origin = new URL(url).origin;
    if (!force && this.sessionInfo && this.sessionCheckOrigin === origin && performance.now() - this.lastSessionCheck < 300_000) {
      if (this.sessionInfo.supported && this.sessionInfo.ok && this.sessionInfo.vm_state === 'RUNNING') {
        return { ...this.sessionInfo };
      }
      if (this.sessionInfo.supported === false) {
        return { ...this.sessionInfo };
      }
    }

    const result = await raceAbort(
      this.page.evaluate(async (wake: boolean) => {
        const fetchJson = async (target: string, init: RequestInit, ms: number) => {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), ms);
          try {
            const res = await fetch(target, { ...init, credentials: 'include', signal: ctrl.signal });
            let data: Record<string, unknown> | null = null;
            try { data = await res.json() as Record<string, unknown>; } catch { /* ignore */ }
            return { status: res.status, ok: res.ok, data };
          } finally {
            clearTimeout(timer);
          }
        };
        try {
          const s = await fetchJson('/api/session', { method: 'GET', headers: { Accept: 'application/json' } }, 6000);
          if (s.status === 401) {
            return { supported: true, ok: false, auth_required: true, status_code: 401 };
          }
          if (!s.ok || !s.data || typeof s.data !== 'object' || !('status' in s.data)) {
            return { supported: false, ok: true, status_code: s.status };
          }
          const st = s.data.status;
          const vmId = (s.data.vm_id as string | null | undefined) ?? null;
          const vmState = (s.data.vm_state as string | null | undefined) ?? null;
          let wakeRequested = false;
          if (wake && st === 'assigned' && vmId && vmState && vmState !== 'RUNNING' && vmState !== 'DISABLED') {
            try {
              const cid = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now());
              const w = await fetchJson('/api/hatch/vm/wake', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ vm_id: vmId, retry_count: 0, connect_attempt_id: cid }),
              }, 5000);
              wakeRequested = Boolean(w.ok);
            } catch { /* ignore */ }
          }
          return {
            supported: true,
            ok: st === 'assigned',
            auth_required: false,
            status: st,
            vm_id: vmId,
            vm_state: vmState,
            wake_requested: wakeRequested,
            checked_at: Math.floor(Date.now() / 1000),
          };
        } catch (err) {
          return { supported: false, ok: true, error: String(err) };
        }
      }, Boolean(wakeVm)),
      signal,
    );

    if (!result || typeof result !== 'object') return { supported: false, ok: true };
    const out = result as Record<string, unknown>;
    this.sessionInfo = out;
    this.lastSessionCheck = performance.now();
    this.sessionCheckOrigin = origin;
    if (out.auth_required) {
      progress?.({ type: 'state', state: 'login_required' });
      throw new Error('Phiên đăng nhập Muse đã hết hạn (HTTP 401). Mở trình duyệt Muse để đăng nhập lại.');
    }
    if (out.wake_requested) {
      progress?.({ type: 'state', state: 'vm_waking', message: 'Cloud VM Muse đang ngủ; đã gửi lệnh đánh thức…' });
    }
    return out;
  }

  async wakeSession(): Promise<Record<string, unknown>> {
    if (this.busy) throw new Error('Browser đang chạy tác vụ');
    this.busy = true;
    try {
      await this.open();
      return await this.checkSession(true, { force: true });
    } finally {
      this.busy = false;
    }
  }

  private async dismissBlockingDialog(): Promise<boolean> {
    if (!this.page || this.page.isClosed()) return false;
    try {
      return Boolean(
        await this.page.evaluate(() => {
          const isVis = (el: Element | null) => {
            if (!el || (el as HTMLElement).hidden) return false;
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden') return false;
            return el.getClientRects().length > 0;
          };
          const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter(isVis);
          for (const d of dialogs) {
            const txt = ((d as HTMLElement).innerText || '').slice(0, 1200);
            if (/\b(log in|sign in|create an account|use another account)\b|đăng nhập|登录/i.test(txt)) {
              return false;
            }
            const btn = d.querySelector('button[aria-label*="close" i], button[aria-label*="đóng" i], button[aria-label*="dismiss" i], button[data-dismiss]');
            if (btn && isVis(btn)) {
              (btn as HTMLElement).click();
              return true;
            }
          }
          return false;
        }),
      );
    } catch {
      return false;
    }
  }

  private async waitPageReady(
    inputSelector: string,
    progress: (event: Record<string, unknown>) => void,
    timeoutMs = 15000,
    signal?: AbortSignal,
  ): Promise<void> {
    const page = this.page!;
    const deadline = performance.now() + timeoutMs;
    let wokeOnce = false;
    let notedHydrating = false;
    let lastState = '';
    while (performance.now() < deadline) {
      checkAborted(signal);
      let state = '';
      try {
        state = await raceAbort(
          page.evaluate((sel: string) => {
            const isVis = (el: Element | null) => {
              if (!el || (el as HTMLElement).hidden) return false;
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden') return false;
              return el.getClientRects().length > 0;
            };
            const hyd = document.querySelector('[data-hatch-shell-hydration-state]');
            if (hyd && hyd.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') {
              return 'hydrating';
            }
            const inputs = [...document.querySelectorAll(sel)].filter(isVis) as Array<HTMLTextAreaElement | HTMLInputElement>;
            if (inputs.length === 0 && document.readyState === 'complete') {
              const txt = (document.body ? (document.body.innerText || '') : '').slice(0, 1500);
              if (/\b(log in|sign in|create an account|use another account)\b|đăng nhập|登录/i.test(txt)) {
                return 'login_required';
              }
            }
            for (const el of document.querySelectorAll('span, div, p, button')) {
              if (el.children.length > 0 || !isVis(el)) continue;
              if (el.closest('pre, code, textarea, [data-message-role="user"], [data-message-role="assistant"]')) continue;
              const t = (el.textContent || '').trim();
              if (t && t.length <= 40 && /^connecting\.{0,3}$/i.test(t)) {
                return 'connecting';
              }
            }
            if (inputs.length > 0 && !inputs[0].disabled) return 'ready';
            return 'waiting';
          }, inputSelector),
          signal,
        );
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
        if (/context was destroyed|navigation/i.test(String(err))) {
          await sleep(100, signal);
          continue;
        }
        return;
      }
      lastState = state || '';
      if (state === 'ready') return;
      if (state === 'login_required') {
        progress({ type: 'state', state: 'login_required' });
        throw new Error('Muse đang yêu cầu đăng nhập. Mở trình duyệt Muse để đăng nhập lại.');
      }
      if (state === 'connecting') {
        if (!wokeOnce) {
          wokeOnce = true;
          progress({ type: 'state', state: 'vm_waking', message: 'Muse đang kết nối Cloud VM (Connecting...)…' });
          try {
            await this.checkSession(true, { force: true, progress, signal });
          } catch (err) {
            if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
            if (err instanceof Error && /hết hạn|đăng nhập/i.test(err.message)) throw err;
          }
        }
        await sleep(150, signal);
        continue;
      }
      if (state === 'hydrating') {
        if (!notedHydrating) {
          notedHydrating = true;
          progress({ type: 'status', message: 'Đang chờ trang Muse khởi tạo xong…' });
        }
        await sleep(100, signal);
        continue;
      }
      await sleep(100, signal);
    }
    if (lastState === 'connecting') {
      throw new Error('Muse đang bị treo ở trạng thái Connecting... (Cloud VM chưa sẵn sàng). Kiểm tra cửa sổ Muse hoặc thử lại sau giây lát.');
    }
  }

  private async attachFilesToComposer(page: Page, filePaths: string[], signal?: AbortSignal): Promise<void> {
    if (!filePaths.length) return;
    checkAborted(signal);
    const inputSelector = this.settings.browser.input_selector;
    const prep = await raceAbort(
      page.evaluate(`(${COMPOSER_ATTACH_SCAN_JS})(${JSON.stringify({ sel: inputSelector, mode: 'prepare' })})`),
      signal,
    ) as { found?: boolean };

    if (!prep?.found) {
      throw new Error('Không tìm thấy ô tải tệp (<input type="file">) trong khung nhập Muse để đính kèm ảnh.');
    }

    try {
      const fileInput = page.locator('input[type="file"][data-bridge-file-input="1"]').first();
      await raceAbort(fileInput.setInputFiles(filePaths), signal);

      const expected = filePaths.length;
      const deadline = performance.now() + 10000;
      let lastChips = 0;
      let stableSince = performance.now();
      while (performance.now() < deadline) {
        checkAborted(signal);
        const state = await raceAbort(
          page.evaluate(`(${COMPOSER_ATTACH_SCAN_JS})(${JSON.stringify({ sel: inputSelector, mode: 'poll' })})`),
          signal,
        ) as { chips: number; inputCount: number; isMuseComposer: boolean };
        if (state.chips >= expected) break;
        if (!state.isMuseComposer && state.inputCount >= expected) {
          await sleep(150, signal);
          break;
        }
        if (state.chips !== lastChips) {
          lastChips = state.chips;
          stableSince = performance.now();
        } else if (state.chips > 0 && performance.now() - stableSince >= 1500) {
          break;
        }
        await sleep(120, signal);
      }
    } finally {
      await page.evaluate(() => {
        for (const el of document.querySelectorAll('input[type="file"][data-bridge-file-input="1"]')) {
          el.removeAttribute('data-bridge-file-input');
        }
      }).catch(() => {});
    }
  }

  private async prepareAndSubmitPrompt(
    page: Page,
    prompt: string,
    attachmentPaths: string[],
    progress?: (event: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): Promise<{ inputLocator: ReturnType<Page['locator']>; beforeUserCount: number }> {
    const config = this.settings.browser;
    await this.waitPageReady(config.input_selector, progress || (() => {}), Math.min(15000, config.timeout_seconds * 1000), signal);
    const inputs = page.locator(config.input_selector);
    try {
      await raceAbort(inputs.first().waitFor({ state: 'visible', timeout: 45000 }), signal);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
      progress?.({ type: 'state', state: 'login_required' });
      if (this.launchedHeadless) {
        throw new Error('Chưa thấy ô nhập Muse (đang chạy Headless). Bỏ chọn "Chạy nền (Headless)" trong Cấu hình → Lưu cấu hình → Mở trình duyệt để đăng nhập lại.', { cause: err });
      }
      throw new Error('Chưa thấy ô nhập Muse. Kiểm tra đăng nhập/URL/selector.', { cause: err });
    }
    const count = await inputs.count();
    const visible = [];
    for (let i = 0; i < count; i++) {
      const nth = inputs.nth(i);
      if (await nth.isVisible()) visible.push(nth);
    }
    if (visible.length !== 1) throw new Error('Ô nhập Muse cần khớp đúng một phần tử hiển thị');

    const beforeUserCount = await raceAbort(page.locator('[data-message-role="user"]').count(), signal);
    await page.locator(config.response_selector).evaluateAll(els =>
      els.forEach(e => {
        (e as HTMLElement).dataset.bridgeSeen = '1';
        (e as HTMLElement).dataset.bridgeSeenId = e.closest('[data-message-role=assistant]')?.getAttribute('data-message-id') || '';
      }),
    );
    await page.evaluate(() => {
      const w = window as unknown as { __bridgeObserver?: MutationObserver; __bridgeRevision?: number };
      if (!w.__bridgeObserver) {
        w.__bridgeRevision = 0;
        w.__bridgeObserver = new MutationObserver(() => { w.__bridgeRevision = (w.__bridgeRevision ?? 0) + 1; });
        w.__bridgeObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
      }
    });
    await this.dismissBlockingDialog();
    if (attachmentPaths.length) {
      await this.attachFilesToComposer(page, attachmentPaths, signal);
    }
    await this.fillComposer(visible[0], prompt, signal);
    progress?.({ type: 'state', state: 'sending' });
    try {
      if (config.send_selector) {
        const sendBtn = page.locator(config.send_selector).first();
        const enableDeadline = performance.now() + (attachmentPaths.length ? 10000 : 2000);
        while (performance.now() < enableDeadline) {
          checkAborted(signal);
          try {
            if (!(await sendBtn.isDisabled())) break;
          } catch {
            break;
          }
          await sleep(50, signal);
        }
        await raceAbort(page.locator(config.send_selector).click({ timeout: 15000 }), signal);
      } else {
        await raceAbort(visible[0].press('Enter'), signal);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
      throw new DeliveryUnknown('Không rõ Muse đã nhận lần gửi này chưa. Không tự bấm Gửi lại; kiểm tra trình duyệt.', { cause: err });
    }
    return { inputLocator: visible[0], beforeUserCount };
  }

  private async fillComposer(locator: ReturnType<Page['locator']>, prompt: string, signal?: AbortSignal): Promise<void> {
    await raceAbort(locator.fill(prompt, { timeout: 15000 }), signal);
    let needsFallback = false;
    try {
      needsFallback = await raceAbort(
        locator.evaluate((el: Element, expectedLen: number) => {
          const isFormValue = (el instanceof HTMLTextAreaElement) || (el instanceof HTMLInputElement);
          if (!isFormValue) return false;
          return (el.value || '').length !== expectedLen;
        }, prompt.length),
        signal,
      );
    } catch {
      needsFallback = false;
    }
    if (needsFallback) {
      await raceAbort(
        locator.evaluate((el: Element, text: string) => {
          (el as HTMLElement).focus();
          const proto = (el instanceof HTMLInputElement) ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, 'value');
          if (desc && typeof desc.set === 'function') desc.set.call(el, text);
          else (el as HTMLTextAreaElement).value = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, prompt),
        signal,
      );
    }
  }

  async readQuota(): Promise<Record<string, unknown>> {
    if (this.busy) throw new Error('Không kiểm tra hạn mức trong lúc agent đang chạy');
    this.busy = true;
    try {
      await this.open();
      await this.waitPageReady(this.settings.browser.input_selector, () => {}, 10000);
      await this.dismissBlockingDialog();
      const page = this.page!;
      try {
        // 1. Click dock Settings trigger using real mouse coordinates (Radix UI requires pointerdown, not synthetic .click())
        const dockDeadline = performance.now() + 6000;
        let clickedDock = false;
        while (performance.now() < dockDeadline) {
          const pt = await page.evaluate(() => {
            const vis = (e: Element) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
            const labels = ['Settings', '設定', '设置', 'Cài đặt'];
            const b = [...document.querySelectorAll('[data-testid="hatch-dock-more"]')].find(vis)
              || [...document.querySelectorAll('button,[role=button]')].find(e => vis(e) && labels.includes((e.getAttribute('aria-label') || '').trim()));
            if (!b) return null;
            (b as HTMLElement).scrollIntoView({ block: 'center', inline: 'nearest' });
            const r = b.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          });
          if (pt && (pt.x > 0 || pt.y > 0)) {
            await page.mouse.click(pt.x, pt.y);
            clickedDock = true;
            break;
          }
          await sleep(150);
        }

        // 2. Click Settings menu item (or detect dialog already opened / fallback to Ctrl+, shortcut)
        const menuDeadline = performance.now() + 6000;
        let openedSettings = false;
        let triedShortcut = false;
        while (performance.now() < menuDeadline) {
          const dialogReady = await page.evaluate(() => {
            const vis = (e: Element) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
            const d = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].find(vis);
            return d ? ((d as HTMLElement).innerText || '').trim().length > 0 : false;
          });
          if (dialogReady) {
            openedSettings = true;
            break;
          }
          const pt = await page.evaluate(() => {
            const vis = (e: Element) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
            const labels = ['Settings', '設定', '设置', 'Cài đặt'];
            const exact = (e: Element) => labels.includes((e.textContent || '').trim());
            const starts = (e: Element) => {
              const t = (e.textContent || '').trim();
              return labels.some(l => t === l || t.startsWith(l + ' ') || t.startsWith(l + '\n') || t.startsWith(l + 'Ctrl') || t.startsWith(l + '⌘'));
            };
            const b = [...document.querySelectorAll('[role=menuitem]')].find(e => vis(e) && (exact(e) || starts(e) || [...e.querySelectorAll('span,div')].some(exact)))
              || [...document.querySelectorAll('[role=menu] button,[role=menu] a,[role=menu] span,[role=menu] div')].find(e => vis(e) && (exact(e) || starts(e)));
            if (!b) return null;
            const r = b.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          });
          if (pt && (pt.x > 0 || pt.y > 0)) {
            await page.mouse.click(pt.x, pt.y);
            openedSettings = true;
            break;
          }
          if (!triedShortcut && performance.now() > menuDeadline - 3200) {
            triedShortcut = true;
            try { await page.keyboard.press('Control+,'); } catch { /* ignore */ }
          }
          await sleep(150);
        }
        if (!openedSettings) {
          throw new Error(clickedDock ? 'Không thấy mục Settings trong menu Muse.' : 'Không tìm thấy nút mở Settings trên trang Muse.');
        }

        const pollDeadline = performance.now() + 10000;
        while (performance.now() < pollDeadline) {
          const dialogText = await page.evaluate(() => {
            const vis = (e: Element) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
            const d = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].find(vis);
            return d ? ((d as HTMLElement).innerText || '') : '';
          });
          const parsed = parseQuotaText(dialogText || '');
          if (parsed.found) {
            const result: Record<string, unknown> = { ...parsed, checked_at: Math.floor(Date.now() / 1000) };
            this.lastQuota = result;
            return result;
          }
          await sleep(200);
        }
        throw new Error('Không đọc được bảng hạn mức Muse (Settings → Usage). Đảm bảo đã đăng nhập Muse.');
      } finally {
        for (let i = 0; i < 2; i++) {
          try { await page.keyboard.press('Escape'); } catch { /* ignore */ }
          await sleep(80);
        }
        await this.dismissBlockingDialog();
      }
    } finally {
      this.busy = false;
    }
  }

  async generate(
    history: SessionEvent[],
    _step: number,
    requestId?: string,
    progress: (event: Record<string, unknown>) => void = () => {},
    mode = 'agent',
    signal?: AbortSignal,
    attachedImages?: Array<{ id: string; name: string; mime: string }> | null,
  ): Promise<Action> {
    const reqId = requestId || crypto.randomBytes(6).toString('hex');
    return this.withLock(async () => {
      checkAborted(signal);
      if (!this.page || this.page.isClosed()) {
        throw new Error('Cửa sổ Muse đã đóng; mở lại để kiểm tra trước khi tạo tác vụ mới');
      }
      const payload = contextPayload(history, this.cursor, this.bootstrap);
      const activeMode = Object.hasOwn(MODE_RANK, mode) ? mode : 'agent';
      let prefix: string;
      if (this.bootstrap) {
        prefix = buildSystemPrompt(activeMode);
      } else {
        const prevMode = this.promptMode || 'agent';
        const upgrade = buildModeUpgradePrompt(prevMode, activeMode);
        if (upgrade) {
          prefix = upgrade + '\nContinue the task using the current request_id.';
        } else if (activeMode === 'chat') {
          prefix = 'Continue in chat mode (read-only). If you need read-only tools, end with one fenced ```json action using the current request_id; otherwise reply directly in Vietnamese markdown.';
        } else {
          prefix = `Continue the task in ${activeMode} mode. Write 1-3 brief lines of reasoning if helpful, then end with one fenced \`\`\`json (or \`\`\`\`muse_action for large edits) action using the current request_id. When done, return {"protocol_version":2,"request_id":"${reqId}","type":"final","message":"..."} immediately; do not repeat redundant read-only checks.`;
        }
      }
      let prompt = `${prefix}\nrequest_id: ${reqId}\n${payload}`;
      const compactInterval = Math.max(4, Math.floor(Number(process.env.MUSE_AUTO_COMPACT_TURNS)) || AUTO_COMPACT_TURNS);
      if (!this.bootstrap && this.turnsInThread > 0 && this.turnsInThread % compactInterval === 0
          && history.length > COMPACT_EVENT_THRESHOLD) {
        const summary = compactEvents(history.slice(0, Math.max(1, history.length - KEEP_RECENT_EVENTS)), history.length);
        prompt = `${prefix}\nrequest_id: ${reqId}\n<memory_refresh>\n${summary}\n</memory_refresh>\n${payload}`;
        progress({ type: 'status', message: 'Đã tự động nén và làm mới ngữ cảnh phiên dài.' });
      }
      let repairHint = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        checkAborted(signal);
        if (attempt > 0) {
          prompt = 'Format repair ONLY: the previous reply was rejected and NO tool was executed.\n'
            + (repairHint ? `Reason: ${repairHint}\n` : '')
            + 'Return ONE fenced ```json (or ````muse_action) object with protocol_version 2, request_id ' + reqId
            + ', and type "tool", "tools", or "final" (use "type":"final" if you are done). Fix the reason above using strict tool arguments and valid escaped JSON.';
        }
        const marker = `[bridge_delivery:${reqId}:${attempt}]`;
        const attachmentPaths = attempt === 0 && attachedImages?.length
          ? this.attachments.resolveIds(attachedImages)
          : [];
        const { text, metric } = await this.exchange(prompt + '\n' + marker, marker, reqId, progress, activeMode, signal, attachmentPaths);
        if (attempt === 0 && attachedImages?.length) {
          await this.attachments.removeIds(attachedImages);
        }
        const domThought = String(metric.thought ?? '');
        const fullText = String(metric.full_text ?? '');
        delete metric.thought;
        delete metric.full_text;
        this.metrics.push(metric);
        if (this.metrics.length > 200) this.metrics.shift();
        progress({ type: 'telemetry', ...metric });

        try {
          const action = parseAction(text, reqId);
          const thought = (domThought || extractThought(text, reqId) || '').trim().slice(0, 4000);
          if (thought) progress({ type: 'thought', text: thought });
          this.cursor = history.length ? (history[history.length - 1].id ?? history.length) : 0;
          this.turnsInThread = this.bootstrap ? 1 : this.turnsInThread + 1;
          this.bootstrap = false;
          if (this.promptMode === null || MODE_RANK[activeMode] > (MODE_RANK[this.promptMode] ?? -1)) {
            this.promptMode = activeMode;
          }
          return action;
        } catch (err) {
          repairHint = formatRepairHint(err);
          const plain = (fullText || text).trim();
          if (plain && !looksLikeProtocolAttempt(plain)) {
            const serviceIssue = detectMuseServiceIssue(plain);
            if (serviceIssue) {
              if (serviceIssue.kind === 'quota_exceeded') {
                progress({ type: 'state', state: 'quota_exceeded', message: serviceIssue.message });
              } else {
                progress({ type: 'status', message: serviceIssue.message });
              }
              throw new Error(serviceIssue.message, { cause: err });
            }
          }
          if (activeMode === 'chat' && plain && !looksLikeProtocolAttempt(plain)) {
            this.cursor = history.length ? (history[history.length - 1].id ?? history.length) : 0;
            this.turnsInThread = this.bootstrap ? 1 : this.turnsInThread + 1;
            this.bootstrap = false;
            if (this.promptMode === null) this.promptMode = activeMode;
            return { type: 'final', message: plain.slice(0, 12000), tool: null, args: {}, calls: null, protocol_version: 2, request_id: reqId };
          }
          if (attempt > 0) throw new BrowserReplyError(text);
          progress({ type: 'status', message: 'JSON chưa hợp lệ; yêu cầu sửa định dạng một lần, chưa chạy công cụ.' });
        }
      }
      throw new Error('unreachable');
    });
  }

  async exchange(
    prompt: string,
    marker: string,
    requestId: string,
    progress: (event: Record<string, unknown>) => void,
    mode = 'agent',
    signal?: AbortSignal,
    attachmentPaths: string[] = [],
  ): Promise<{ text: string; metric: Record<string, unknown> }> {
    checkAborted(signal);
    const page = this.page!;
    const config = this.settings.browser;
    const started = performance.now();
    const { inputLocator } = await this.prepareAndSubmitPrompt(page, prompt, attachmentPaths, progress, signal);

    const ackDeadline = performance.now() + Math.min(20, config.timeout_seconds) * 1000;
    let ack = false;
    let lastStuckCheck = 0;
    while (performance.now() < ackDeadline) {
      checkAborted(signal);
      try {
        ack = await raceAbort(page.locator('[data-message-role="user"]').filter({ hasText: marker }).count(), signal) > 0;
        if (ack) break;
        const nowAck = performance.now();
        if (nowAck - started >= 10000 && nowAck - lastStuckCheck >= 1000) {
          lastStuckCheck = nowAck;
          const stuck = await raceAbort(
            page.evaluate(() => {
              const vis = (e: Element) => {
                if (!e || (e as HTMLElement).hidden) return false;
                const st = getComputedStyle(e);
                if (st.display === 'none' || st.visibility === 'hidden') return false;
                const r = e.getBoundingClientRect();
                return r.width > 0 || r.height > 0;
              };
              for (const el of document.querySelectorAll('span, div, p, button')) {
                if (el.children.length > 0 || !vis(el)) continue;
                if (el.closest('pre, code, textarea, [data-message-role="user"], [data-message-role="assistant"]')) continue;
                const t = (el.textContent || '').trim();
                if (!t || t.length > 60) continue;
                if (/^still sending\b/i.test(t) || (t.length <= 40 && /^connecting\.{0,3}$/i.test(t))) return true;
              }
              return false;
            }),
            signal,
          );
          if (stuck) {
            throw new DeliveryUnknown('Muse đang bị kẹt ở trạng thái "Still sending" / "Connecting..." (Cloud VM chưa phản hồi). Kiểm tra hội thoại; không tự gửi lại.');
          }
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || signal?.aborted || err instanceof DeliveryUnknown) throw err;
        if (!/context was destroyed|navigation/i.test(String(err))) {
          throw new DeliveryUnknown('Mất ngữ cảnh trang Muse sau khi gửi; không tự gửi lại.', { cause: err });
        }
      }
      await sleep(80, signal);
    }
    if (!ack) {
      let unsentLen = 0;
      try {
        unsentLen = Number(await inputLocator.evaluate((el: Element) => ((el as HTMLTextAreaElement).value || '').length)) || 0;
      } catch {
        unsentLen = 0;
      }
      const detail = unsentLen > 0 ? ` (ô nhập vẫn còn ${unsentLen} ký tự chưa gửi đi)` : '';
      throw new DeliveryUnknown(`Không thấy xác nhận prompt trong hội thoại Muse${detail}. Trạng thái gửi chưa rõ; không tự gửi lại.`);
    }

    const acknowledged = performance.now();
    progress({ type: 'state', state: 'generating' });
    const deadline = started + config.timeout_seconds * 1000;
    let previous = '';
    let changedAt = performance.now();
    let lastProgress = 0;
    let revision = -1;
    let text = '';
    let fullText = '';
    let thoughtText = '';
    let valid = false;
    let snapshot: { texts: Array<{ id?: string | null; text: string; full_text?: string; thought?: string }>; hasStop?: boolean; pageIssue?: string; revision?: number } = { texts: [], hasStop: false, pageIssue: '', revision: -1 };
    let lastSnapshot = 0;

    while (performance.now() < deadline) {
      checkAborted(signal);
      try {
        const observed = await raceAbort(page.evaluate(() => (window as unknown as { __bridgeRevision?: number }).__bridgeRevision ?? 0), signal);
        if (observed !== revision || performance.now() - lastSnapshot >= 350) {
          snapshot = await raceAbort(page.evaluate(
            `(${SNAPSHOT_JS})(${JSON.stringify([config.response_selector, requestId, mode, config.stop_selector])})`,
          ), signal) as typeof snapshot;
          lastSnapshot = performance.now();
        }
        revision = observed;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
        if (/context was destroyed|navigation/i.test(String(err))) {
          await sleep(150, signal);
          continue;
        }
        throw new DeliveryUnknown('Mất kết nối trang Muse khi đang chờ câu trả lời; không tự gửi lại.', { cause: err });
      }
      const candidates = snapshot.texts || [];
      const matching = candidates.filter(item => item.text.includes(requestId));
      const picked = matching.length ? matching[matching.length - 1] : (candidates.length ? candidates[candidates.length - 1] : null);
      text = picked ? picked.text : '';
      fullText = picked ? (picked.full_text || text) : '';
      thoughtText = picked ? (picked.thought || '').trim() : '';

      if (text !== previous) {
        previous = text;
        changedAt = performance.now();
        valid = false;
        try {
          parseAction(text, requestId);
          valid = true;
        } catch { /* partial reply */ }
        if (performance.now() - lastProgress >= 100) {
          let preview = extractPartialFinalMessage(text);
          if (!preview && mode === 'chat' && fullText && !looksLikeProtocolAttempt(fullText)
            && !['{', '```json', '```muse_action', '````muse_action'].some(p => fullText.trimStart().startsWith(p))) {
            preview = fullText.slice(0, 12000);
          }
          progress({
            type: 'progress',
            characters: text.length,
            request_id: requestId,
            ...(preview ? { preview } : {}),
          });
          lastProgress = performance.now();
        }
      }

      const stopped = config.stop_selector ? !snapshot.hasStop : true;
      const chatPlainReady = mode === 'chat' && Boolean(fullText.trim()) && !looksLikeProtocolAttempt(fullText) && Boolean(config.stop_selector) && stopped;
      const settleMs = valid && config.stop_selector ? 250 : (chatPlainReady ? 350 : Math.max(4, config.stable_seconds) * 1000);
      if (!text && (snapshot.pageIssue === 'still_sending' || snapshot.pageIssue === 'connecting') && performance.now() - acknowledged >= 12000) {
        throw new DeliveryUnknown('Muse đang bị kẹt ở trạng thái "Still sending" / "Connecting..." (Cloud VM phản hồi chậm hoặc mất kết nối). Kiểm tra hội thoại; không tự gửi lại.');
      }
      if (text.trim() && stopped && performance.now() - changedAt >= settleMs) {
        const completed = performance.now();
        const receivedText = fullText || text;
        const estPrompt = estimateTokens(prompt);
        const estCompletion = estimateTokens(receivedText);
        return {
          text,
          metric: {
            request_id: requestId,
            sent_characters: prompt.length,
            received_characters: receivedText.length,
            est_prompt_tokens: estPrompt,
            est_completion_tokens: estCompletion,
            est_total_tokens: estPrompt + estCompletion,
            submit_ack_ms: Math.round(acknowledged - started),
            model_ms: Math.round(changedAt - acknowledged),
            settle_ms: Math.round(completed - changedAt),
            total_ms: Math.round(completed - started),
            assistant_message_id: picked?.id ?? null,
            full_text: fullText,
            ...(thoughtText ? { thought: thoughtText.slice(0, 4000) } : {}),
          },
        };
      }
      await sleep(revision ? 80 : 150, signal);
    }
    throw new DeliveryUnknown('Muse đã nhận prompt nhưng chưa có câu trả lời hoàn chỉnh. Kiểm tra hội thoại; không tự gửi lại.');
  }

  async chatComplete(
    prompt: string,
    options: { attachmentPaths?: string[]; onDelta?: (chunk: string) => void; signal?: AbortSignal } = {},
  ): Promise<{ text: string; prompt_tokens: number; completion_tokens: number; total_tokens: number }> {
    if (this.busy) {
      throw new Error('Muse đang xử lý một tác vụ khác. Chờ tác vụ đó hoàn tất.');
    }
    const config = this.settings.browser;
    if (!config.response_selector) {
      throw new Error('Cần cấu hình CSS selector chỉ chọn các câu trả lời của Muse trước khi chạy Browser.');
    }
    const attachmentPaths = options.attachmentPaths || [];
    const signal = options.signal;
    this.busy = true;
    try {
      return await this.withLock(async () => {
        checkAborted(signal);
        let reuseClean = false;
        if (this.page && !this.page.isClosed()) {
          try {
            const currentUrl = (this.page.url() || '').trim();
            const userCount = await this.page.locator('[data-message-role="user"]').count();
            reuseClean = currentUrl === config.url && userCount === 0;
          } catch {
            reuseClean = false;
          }
        }
        await this.open(config.url, !reuseClean);
        const page = this.page!;
        const started = performance.now();
        const { beforeUserCount } = await this.prepareAndSubmitPrompt(page, prompt, attachmentPaths, undefined, signal);

        const ackDeadline = performance.now() + Math.min(20, config.timeout_seconds) * 1000;
        let ack = false;
        while (performance.now() < ackDeadline) {
          checkAborted(signal);
          try {
            if (await raceAbort(page.locator('[data-message-role="user"]').count(), signal) > beforeUserCount) {
              ack = true;
              break;
            }
          } catch (err) {
            if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
            if (!/context was destroyed|navigation/i.test(String(err))) {
              throw new DeliveryUnknown('Mất ngữ cảnh trang Muse sau khi gửi.', { cause: err });
            }
          }
          await sleep(80, signal);
        }
        if (!ack) {
          throw new DeliveryUnknown('Không thấy xác nhận prompt trong hội thoại Muse.');
        }

        const acknowledged = performance.now();
        const deadline = started + config.timeout_seconds * 1000;
        let previous = '';
        let emitted = '';
        let changedAt = performance.now();
        let revision = -1;
        let lastSnapshot = 0;
        let snapshot: { texts: Array<{ id?: string | null; text: string; full_text?: string }>; hasStop?: boolean; pageIssue?: string } = {
          texts: [],
          hasStop: false,
          pageIssue: '',
        };

        while (performance.now() < deadline) {
          checkAborted(signal);
          try {
            const observed = await raceAbort(page.evaluate(() => (window as unknown as { __bridgeRevision?: number }).__bridgeRevision ?? 0), signal);
            if (observed !== revision || performance.now() - lastSnapshot >= 250) {
              snapshot = await raceAbort(page.evaluate(
                `(${SNAPSHOT_JS})(${JSON.stringify([config.response_selector, '', 'chat', config.stop_selector])})`,
              ), signal) as typeof snapshot;
              lastSnapshot = performance.now();
            }
            revision = observed;
          } catch (err) {
            if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
            if (/context was destroyed|navigation/i.test(String(err))) {
              await sleep(150, signal);
              continue;
            }
            throw new DeliveryUnknown('Mất kết nối trang Muse khi đang chờ câu trả lời.', { cause: err });
          }

          const candidates = snapshot.texts || [];
          const picked = candidates.length ? candidates[candidates.length - 1] : null;
          const fullText = picked ? (picked.full_text || picked.text || '') : '';

          if (fullText !== previous) {
            previous = fullText;
            changedAt = performance.now();
            if (fullText.startsWith(emitted) && fullText.length > emitted.length) {
              const delta = fullText.slice(emitted.length);
              emitted = fullText;
              options.onDelta?.(delta);
            }
          }

          const stopped = config.stop_selector ? !snapshot.hasStop : true;
          const settleMs = config.stop_selector ? 350 : Math.max(2, config.stable_seconds) * 1000;
          if (!fullText && (snapshot.pageIssue === 'still_sending' || snapshot.pageIssue === 'connecting') && performance.now() - acknowledged >= 12000) {
            throw new DeliveryUnknown('Muse đang bị kẹt ở trạng thái "Still sending" / "Connecting..." (Cloud VM phản hồi chậm hoặc mất kết nối).');
          }
          if (fullText.trim() && stopped && performance.now() - changedAt >= settleMs) {
            const issue = detectMuseServiceIssue(fullText);
            if (issue) throw new Error(issue.message);
            if (fullText.startsWith(emitted) && fullText.length > emitted.length) {
              options.onDelta?.(fullText.slice(emitted.length));
            } else if (!emitted && fullText) {
              options.onDelta?.(fullText);
            }
            const promptTokens = estimateTokens(prompt);
            const completionTokens = estimateTokens(fullText);
            return {
              text: fullText,
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            };
          }
          await sleep(revision ? 60 : 120, signal);
        }
        throw new DeliveryUnknown('Muse đã nhận prompt nhưng chưa có câu trả lời hoàn chỉnh.');
      });
    } finally {
      this.busy = false;
    }
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    this.page = null;
    this.launchedHeadless = false;
    this.lastSessionCheck = 0;
    this.sessionCheckOrigin = null;
    this.sessionInfo = null;
    this.lastQuota = null;
    this.turnsInThread = 0;
    if (ctx) {
      try { await ctx.close(); } catch { /* ignore */ }
    }
  }
}
