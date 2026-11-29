import * as vscode from 'vscode';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import { spawn } from 'node:child_process';
import { backendUrl } from './client';

export const REQUIRED_SCHEMA_VERSION = 4;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

let startingBackend: Promise<void> | undefined;

export function localDataDir() {
  if (process.env.MUSE_AGENT_DATA_DIR) return process.env.MUSE_AGENT_DATA_DIR;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'MuseAgent');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'MuseAgent');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'MuseAgent');
}

export async function readToken(secrets: vscode.SecretStorage) {
  const saved = await secrets.get('backendToken');
  if (saved) return saved;
  const tokenPath = path.join(localDataDir(), 'auth-token');
  try {
    const value = (await fs.readFile(tokenPath, 'utf8')).trim();
    if (value.length < 32) throw new Error('Token không hợp lệ');
    return value;
  } catch {
    throw new Error('Chưa tìm thấy token backend. Khởi động lại cửa sổ hoặc dùng lệnh Muse Agent: Nhập token backend từ file.');
  }
}

async function probeBackend(origin: string, expectedVersion?: string): Promise<'ready' | 'outdated' | 'down'> {
  try {
    const response = await fetch(origin + '/health', { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return 'down';
    const data = await response.json() as { app?: string; schema_version?: number; version?: string };
    if (data?.app !== 'muse-agent-trial') return 'down';
    if (data.schema_version !== REQUIRED_SCHEMA_VERSION) return 'outdated';
    if (expectedVersion && data.version !== expectedVersion) return 'outdated';
    return 'ready';
  } catch {
    return 'down';
  }
}

function preferWindowlessPython(pythonPath: string) {
  if (process.platform === 'win32') {
    const base = path.basename(pythonPath).toLowerCase();
    if (base === 'pythonw.exe') return { executable: pythonPath, windowless: true };
    if (base === 'python.exe') {
      const pythonw = path.join(path.dirname(pythonPath), 'pythonw.exe');
      if (fsSync.existsSync(pythonw)) return { executable: pythonw, windowless: true };
    }
  }
  return { executable: pythonPath, windowless: false };
}

function pathStartsWith(candidate: string, prefix: string) {
  const a = path.resolve(candidate);
  const b = path.resolve(prefix);
  const left = process.platform === 'win32' ? a.toLowerCase() : a;
  const right = process.platform === 'win32' ? b.toLowerCase() : b;
  return left === right || left.startsWith(right.endsWith(path.sep) ? right : right + path.sep);
}

function findPythonForSource(sourceRoot: string, devHome?: string) {
  const candidates: string[] = [];
  const homes = [devHome, process.env.MUSE_AGENT_DEV_HOME, path.join(path.dirname(sourceRoot), path.basename(sourceRoot) + '-runtime')].filter(Boolean) as string[];
  for (const home of homes) {
    candidates.push(path.join(home, '.venv', 'Scripts', 'pythonw.exe'), path.join(home, '.venv', 'Scripts', 'python.exe'), path.join(home, '.venv', 'bin', 'python'));
  }
  candidates.push(path.join(sourceRoot, '.venv', 'Scripts', 'pythonw.exe'), path.join(sourceRoot, '.venv', 'Scripts', 'python.exe'), path.join(sourceRoot, '.venv', 'bin', 'python'));
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return { ...preferWindowlessPython(candidate), devHome: homes.find(h => pathStartsWith(candidate, h)) };
  }
  return undefined;
}

function isMuseSourceDir(dir: string) {
  return fsSync.existsSync(path.join(dir, 'backend', '__main__.py')) && fsSync.existsSync(path.join(dir, 'backend', 'providers.py'));
}

interface LaunchSpec {
  executable: string;
  args: string[];
  cwd: string;
  windowless: boolean;
  extraEnv?: Record<string, string>;
}

async function resolveBackendLaunch(options: { backendPath?: string; extensionPath: string; currentRoot: string }): Promise<LaunchSpec | undefined> {
  const explicit = options.backendPath?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (isMuseSourceDir(resolved)) {
      const py = findPythonForSource(resolved);
      if (py) {
        return {
          executable: py.executable,
          args: ['-m', 'backend'],
          cwd: resolved,
          windowless: py.windowless,
          ...(py.devHome ? { extraEnv: { PYTHONPYCACHEPREFIX: path.join(py.devHome, 'cache', 'pycache') } } : {}),
        };
      }
    }
  }

  const bundledServer = path.join(options.extensionPath, 'dist', 'server', 'index.js');
  if (fsSync.existsSync(bundledServer)) {
    return {
      executable: process.execPath,
      args: [bundledServer],
      cwd: options.extensionPath,
      windowless: true,
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }

  const roots = [process.env.MUSE_AGENT_SOURCE_ROOT?.trim(), path.resolve(options.extensionPath, '..')].filter(Boolean) as string[];
  for (const root of roots) {
    const resolved = path.resolve(root);
    if (isMuseSourceDir(resolved)) {
      const py = findPythonForSource(resolved);
      if (py) {
        return {
          executable: py.executable,
          args: ['-m', 'backend'],
          cwd: resolved,
          windowless: py.windowless,
          ...(py.devHome ? { extraEnv: { PYTHONPYCACHEPREFIX: path.join(py.devHome, 'cache', 'pycache') } } : {}),
        };
      }
    }
  }
  if (options.currentRoot) {
    const resolved = path.resolve(options.currentRoot);
    if (isMuseSourceDir(resolved)) {
      const py = findPythonForSource(resolved);
      if (py) {
        return {
          executable: py.executable,
          args: ['-m', 'backend'],
          cwd: resolved,
          windowless: py.windowless,
          ...(py.devHome ? { extraEnv: { PYTHONPYCACHEPREFIX: path.join(py.devHome, 'cache', 'pycache') } } : {}),
        };
      }
    }
  }
  return undefined;
}

async function shutdownOutdatedBackend(origin: string, secrets: vscode.SecretStorage) {
  try {
    const authToken = await readToken(secrets);
    const response = await fetch(origin + '/api/admin/shutdown', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + authToken },
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return false;
  } catch {
    return false;
  }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (await probeBackend(origin) === 'down') return true;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return false;
}

async function rotateIfLarge(filePath: string) {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_LOG_BYTES) {
      await fs.rename(filePath, filePath + '.1').catch(() => {});
    }
  } catch { /* log file does not exist yet */ }
}

export async function ensureBackend(options: {
  rawBackendUrl: string;
  backendPath?: string;
  extensionPath: string;
  currentRoot: string;
  secrets: vscode.SecretStorage;
  expectedVersion?: string;
}) {
  const origin = backendUrl(options.rawBackendUrl);
  const state = await probeBackend(origin, options.expectedVersion);
  if (state === 'ready') return;
  if (!startingBackend) {
    startingBackend = (async () => {
      const currentState = await probeBackend(origin, options.expectedVersion);
      if (currentState === 'ready') return;
      if (currentState === 'outdated') {
        const stopped = await shutdownOutdatedBackend(origin, options.secrets);
        if (!stopped) {
          throw new Error('Backend cũ đang chạy và chưa tự dừng được (có thể đang có tác vụ). Hãy dừng backend cũ rồi bấm Kết nối lại.');
        }
      }
      const launch = await resolveBackendLaunch(options);
      if (!launch) {
        throw new Error('Không tìm thấy backend Muse Agent. Hãy cài đặt lại extension hoặc cấu hình museAgent.backendPath.');
      }
      const dataDir = localDataDir();
      await fs.mkdir(dataDir, { recursive: true });
      const stdoutLog = path.join(dataDir, 'backend.stdout.log');
      const stderrLog = path.join(dataDir, 'backend.stderr.log');
      await Promise.all([rotateIfLarge(stdoutLog), rotateIfLarge(stderrLog)]);
      const parsed = new URL(origin);
      const port = parsed.port || '8766';
      const env: NodeJS.ProcessEnv = { ...process.env, ...launch.extraEnv, MUSE_AGENT_PORT: port };
      if (process.platform === 'linux' && process.env.WSL_DISTRO_NAME) {
        if (!env.DISPLAY) env.DISPLAY = ':0';
        if (!env.WAYLAND_DISPLAY) env.WAYLAND_DISPLAY = 'wayland-0';
      }
      let exited: number | string | undefined;
      let spawnError: Error | undefined;
      let outFd: number | undefined;
      let errFd: number | undefined;
      try {
        outFd = fsSync.openSync(stdoutLog, 'a');
        errFd = fsSync.openSync(stderrLog, 'a');
        const child = spawn(launch.executable, launch.args, {
          cwd: launch.cwd,
          env,
          detached: true,
          windowsHide: true,
          stdio: ['ignore', outFd, errFd],
        });
        child.once('error', err => { spawnError = err; });
        child.once('exit', code => { exited = code ?? 'signal'; });
        child.unref();
      } finally {
        if (outFd !== undefined) fsSync.closeSync(outFd);
        if (errFd !== undefined) fsSync.closeSync(errFd);
      }
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        if (spawnError) throw new Error(`Không khởi động được backend: ${spawnError.message}`);
        if (exited !== undefined) {
          if (await probeBackend(origin, options.expectedVersion) === 'ready') return;
          throw new Error(`Backend thoát sớm (${exited}). Kiểm tra log tại ${stderrLog}.`);
        }
        if (await probeBackend(origin, options.expectedVersion) === 'ready') return;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      throw new Error(`Đã khởi động backend nhưng cổng ${port} chưa phản hồi sau 12 giây. Kiểm tra log tại ${stderrLog}.`);
    })().finally(() => { startingBackend = undefined; });
  }
  await startingBackend;
}
