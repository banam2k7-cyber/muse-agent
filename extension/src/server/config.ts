import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface BrowserSettings {
  url: string;
  input_selector: string;
  send_selector: string;
  response_selector: string;
  stop_selector: string;
  timeout_seconds: number;
  stable_seconds: number;
  headless: boolean;
}

export const DEFAULT_BROWSER_SETTINGS: BrowserSettings = {
  url: 'https://muse.ai/thread/new',
  input_selector: 'textarea[aria-label="Message"]',
  send_selector: 'button[aria-label="Send"]',
  response_selector: '[data-message-role="assistant"] [data-hatch-assistant-message-body]',
  stop_selector: 'button[aria-label="Stop"]',
  timeout_seconds: 180,
  stable_seconds: 4,
  headless: false,
};

export function localDataDir(): string {
  if (process.env.MUSE_AGENT_DATA_DIR) return path.resolve(process.env.MUSE_AGENT_DATA_DIR);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'MuseAgent');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'MuseAgent');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'MuseAgent');
}

export function validateBrowserSettings(raw: unknown): BrowserSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Cấu hình trình duyệt không hợp lệ');
  }
  const input = raw as Record<string, unknown>;
  const strField = (key: keyof BrowserSettings, fallback: string): string => {
    const v = input[key] === undefined ? fallback : input[key];
    if (typeof v !== 'string') throw new Error(`Trường ${key} phải là chuỗi`);
    return v;
  };
  const url = strField('url', DEFAULT_BROWSER_SETTINGS.url);
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('URL phải bắt đầu bằng http:// hoặc https://');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
      throw new Error('URL phải bắt đầu bằng http:// hoặc https://');
    }
  }
  const timeoutRaw = input.timeout_seconds === undefined ? DEFAULT_BROWSER_SETTINGS.timeout_seconds : input.timeout_seconds;
  if (typeof timeoutRaw !== 'number' || !Number.isInteger(timeoutRaw) || timeoutRaw < 10 || timeoutRaw > 600) {
    throw new Error('timeout_seconds phải là số nguyên từ 10 đến 600');
  }
  const stableRaw = input.stable_seconds === undefined ? DEFAULT_BROWSER_SETTINGS.stable_seconds : input.stable_seconds;
  if (typeof stableRaw !== 'number' || !Number.isFinite(stableRaw) || stableRaw < 1 || stableRaw > 20) {
    throw new Error('stable_seconds phải từ 1 đến 20');
  }
  const headlessRaw = input.headless === undefined ? DEFAULT_BROWSER_SETTINGS.headless : input.headless;
  if (typeof headlessRaw !== 'boolean') {
    throw new Error('headless phải là boolean');
  }
  return {
    url,
    input_selector: strField('input_selector', DEFAULT_BROWSER_SETTINGS.input_selector),
    send_selector: strField('send_selector', DEFAULT_BROWSER_SETTINGS.send_selector),
    response_selector: strField('response_selector', DEFAULT_BROWSER_SETTINGS.response_selector),
    stop_selector: strField('stop_selector', DEFAULT_BROWSER_SETTINGS.stop_selector),
    timeout_seconds: timeoutRaw,
    stable_seconds: stableRaw,
    headless: headlessRaw,
  };
}

/** Local settings & auth-token storage (dedicated browser profile stays in dataDir). */
export class Settings {
  readonly dataDir: string;
  readonly tokenPath: string;
  readonly token: string;
  readonly browserPath: string;
  browser: BrowserSettings;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ? path.resolve(dataDir) : localDataDir();
    fsSync.mkdirSync(this.dataDir, { recursive: true });
    this.tokenPath = path.join(this.dataDir, 'auth-token');
    if (!fsSync.existsSync(this.tokenPath)) {
      try {
        fsSync.writeFileSync(this.tokenPath, crypto.randomBytes(32).toString('base64url'), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    this.token = fsSync.readFileSync(this.tokenPath, 'utf8').trim();
    if (this.token.length < 32) {
      throw new Error('Token local không hợp lệ; cần ít nhất 32 ký tự');
    }
    this.browserPath = path.join(this.dataDir, 'browser.json');
    if (fsSync.existsSync(this.browserPath)) {
      this.browser = validateBrowserSettings(JSON.parse(fsSync.readFileSync(this.browserPath, 'utf8')));
    } else {
      this.browser = { ...DEFAULT_BROWSER_SETTINGS };
    }
  }

  saveBrowser(settings: BrowserSettings): void {
    const validated = validateBrowserSettings(settings);
    const tmp = this.browserPath + '.tmp';
    fsSync.writeFileSync(tmp, JSON.stringify(validated, null, 2), 'utf8');
    fsSync.renameSync(tmp, this.browserPath);
    this.browser = validated;
  }
}
