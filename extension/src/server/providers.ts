import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { Settings } from './config';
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

const SNAPSHOT_JS_PATH = path.resolve(__dirname, '../../media/browser_dom.js');
const SNAPSHOT_JS = fsSync.readFileSync(SNAPSHOT_JS_PATH, 'utf8');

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
    for (const key of ['path', 'sha256', 'exit_code', 'replacements']) {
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
  context: BrowserContext | null = null;
  page: Page | null = null;
  busy = false;
  cursor = 0;
  bootstrap = true;
  promptMode: string | null = null;
  metrics: Array<Record<string, unknown>> = [];
  private openPromise: Promise<{ opened: boolean; message: string }> | null = null;
  private lockPromise: Promise<void> = Promise.resolve();

  constructor(settings: Settings) {
    this.settings = settings;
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

  async open(target?: string, force = false): Promise<{ opened: boolean; message: string }> {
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

  private async _openImpl(target?: string, force = false): Promise<{ opened: boolean; message: string }> {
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
      const headless = process.env.MUSE_TEST_HEADLESS === '1';
      const candidates = browserCandidates();
      let lastErr: unknown;
      for (const cand of candidates) {
        try {
          this.context = await chromium.launchPersistentContext(profileDir, {
            headless,
            viewport: { width: 1280, height: 900 },
            args: ['--window-position=80,60', '--window-size=1280,900'],
            ...(cand.channel ? { channel: cand.channel } : {}),
            ...(cand.executablePath ? { executablePath: cand.executablePath } : {}),
          });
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
    try {
      const cdp = await this.context.newCDPSession(this.page);
      try {
        const win = await cdp.send('Browser.getWindowForTarget') as { windowId: number };
        await cdp.send('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } });
      } finally {
        await cdp.detach();
      }
    } catch { /* CDP resize is best-effort */ }
    await this.page.bringToFront();
    return { opened: true, message: 'Đăng nhập Muse thủ công trong cửa sổ Chromium. Không đóng cửa sổ này khi chạy agent.' };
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
      this.promptMode = usable ? (session?.prompt_mode ?? 'chat') : null;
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

  async generate(
    history: SessionEvent[],
    _step: number,
    requestId?: string,
    progress: (event: Record<string, unknown>) => void = () => {},
    mode = 'agent',
    signal?: AbortSignal,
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
          prefix = `Continue the task in ${activeMode} mode. Write 1-3 brief lines of reasoning if helpful, then end with one fenced \`\`\`json (or \`\`\`\`muse_action for large edits) action using the current request_id.`;
        }
      }
      let prompt = `${prefix}\nrequest_id: ${reqId}\n${payload}`;
      let repairHint = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        checkAborted(signal);
        if (attempt > 0) {
          prompt = 'Format repair ONLY: the previous reply was rejected and NO tool was executed.\n'
            + (repairHint ? `Reason: ${repairHint}\n` : '')
            + 'Return ONE fenced ```json (or ````muse_action) object with protocol_version 2 and request_id ' + reqId
            + '. Fix the reason above using strict tool arguments and valid escaped JSON.';
        }
        const marker = `[bridge_delivery:${reqId}:${attempt}]`;
        const { text, metric } = await this.exchange(prompt + '\n' + marker, marker, reqId, progress, activeMode, signal);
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
          this.bootstrap = false;
          if (this.promptMode === null || MODE_RANK[activeMode] > (MODE_RANK[this.promptMode] ?? -1)) {
            this.promptMode = activeMode;
          }
          return action;
        } catch (err) {
          repairHint = formatRepairHint(err);
          const plain = (fullText || text).trim();
          if (activeMode === 'chat' && plain && !looksLikeProtocolAttempt(plain)) {
            this.cursor = history.length ? (history[history.length - 1].id ?? history.length) : 0;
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
  ): Promise<{ text: string; metric: Record<string, unknown> }> {
    checkAborted(signal);
    const page = this.page!;
    const config = this.settings.browser;
    const started = performance.now();
    const inputs = page.locator(config.input_selector);
    try {
      await raceAbort(inputs.first().waitFor({ state: 'visible', timeout: 45000 }), signal);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
      progress({ type: 'state', state: 'login_required' });
      throw new Error('Chưa thấy ô nhập Muse. Kiểm tra đăng nhập/URL/selector.', { cause: err });
    }
    const count = await inputs.count();
    const visible = [];
    for (let i = 0; i < count; i++) {
      const nth = inputs.nth(i);
      if (await nth.isVisible()) visible.push(nth);
    }
    if (visible.length !== 1) throw new Error('Ô nhập Muse cần khớp đúng một phần tử hiển thị');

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
    await raceAbort(visible[0].fill(prompt, { timeout: 15000 }), signal);
    progress({ type: 'state', state: 'sending' });
    try {
      if (config.send_selector) await raceAbort(page.locator(config.send_selector).click({ timeout: 15000 }), signal);
      else await raceAbort(visible[0].press('Enter'), signal);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
      throw new DeliveryUnknown('Không rõ Muse đã nhận lần gửi này chưa. Không tự bấm Gửi lại; kiểm tra trình duyệt.', { cause: err });
    }

    const ackDeadline = performance.now() + Math.min(20, config.timeout_seconds) * 1000;
    let ack = false;
    while (performance.now() < ackDeadline) {
      checkAborted(signal);
      try {
        ack = await raceAbort(page.locator('[data-message-role="user"]').filter({ hasText: marker }).count(), signal) > 0;
        if (ack) break;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err;
        if (!/context was destroyed|navigation/i.test(String(err))) {
          throw new DeliveryUnknown('Mất ngữ cảnh trang Muse sau khi gửi; không tự gửi lại.', { cause: err });
        }
      }
      await sleep(80, signal);
    }
    if (!ack) {
      throw new DeliveryUnknown('Không thấy xác nhận prompt trong hội thoại Muse. Trạng thái gửi chưa rõ; không tự gửi lại.');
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
    let snapshot: { texts: Array<{ id?: string | null; text: string; full_text?: string; thought?: string }>; hasStop?: boolean; revision?: number } = { texts: [], hasStop: false, revision: -1 };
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
      if (text.trim() && stopped && performance.now() - changedAt >= settleMs) {
        const completed = performance.now();
        return {
          text,
          metric: {
            request_id: requestId,
            sent_characters: prompt.length,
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

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    this.page = null;
    if (ctx) {
      try { await ctx.close(); } catch { /* ignore */ }
    }
  }
}
