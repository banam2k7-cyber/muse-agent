'use strict';
// Bootstrap uses only Node standard modules. All installed tools live outside source.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const paths = require('./dev-paths.cjs');
const commands = new Set(['setup', 'build', 'typecheck', 'test', 'package', 'test:host', 'test:live', 'verify', 'deploy', 'check-syntax']);

const JS_SYNTAX_TARGETS = [
  'backend/browser_dom.js',
  'extension/media/browser_dom.js',
  'extension/media/markdown.js',
  'extension/media/chat-render.js',
  'extension/media/chat-composer.js',
  'extension/media/chat.js',
];

async function stage() {
  await fs.mkdir(paths.extension, { recursive: true });
  await fs.mkdir(paths.artifacts, { recursive: true });
  await fs.rm(path.join(paths.extension, 'dist'), { recursive: true, force: true });
  for (const dir of ['src', 'media', 'test']) {
    await fs.rm(path.join(paths.extension, dir), { recursive: true, force: true });
  }
  for (const name of ['src', 'media', 'test', 'package.json', 'package-lock.json', 'tsconfig.json', '.vscodeignore', 'README.md', 'LICENSE']) {
    await fs.cp(path.join(paths.repo, 'extension', name), path.join(paths.extension, name), { recursive: true, force: true });
  }
}

function exec(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const capture = Boolean(options.capture);
    const child = spawn(command, args, {
      cwd: options.cwd || paths.repo,
      windowsHide: true,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      env: options.env || process.env,
    });
    let stdout = '';
    let stderr = '';
    if (capture) {
      child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    }
    child.once('error', err => {
      if (options.allowFailure) resolve({ code: -1, stdout, stderr: err.message });
      else reject(err);
    });
    child.once('close', code => {
      if (code === 0 || options.allowFailure) resolve({ code, stdout, stderr });
      else reject(new Error(`${path.basename(command)} exit code ${code}${stderr ? ': ' + stderr.trim() : ''}`));
    });
  });
}

function npm(args) {
  const env = { ...process.env, MUSE_AGENT_SOURCE_ROOT: paths.repo, MUSE_AGENT_DEV_HOME: paths.home, MUSE_ARTIFACT_DIR: paths.artifacts };
  if (process.platform === 'win32') {
    return exec(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd ' + args.join(' ')], { cwd: paths.extension, env });
  }
  return exec('npm', args, { cwd: paths.extension, env });
}

async function ensureNodeModules() {
  const installedLock = path.join(paths.extension, '.installed-lock');
  const lock = await fs.readFile(path.join(paths.extension, 'package-lock.json'), 'utf8');
  if (!await fs.stat(path.join(paths.extension, 'node_modules')).catch(() => null) || await fs.readFile(installedLock, 'utf8').catch(() => '') !== lock) {
    await npm(['ci']);
    await fs.writeFile(installedLock, lock);
  }
}

async function pkgInfo() {
  const raw = await fs.readFile(path.join(paths.repo, 'extension', 'package.json'), 'utf8');
  const pkg = JSON.parse(raw);
  return {
    name: pkg.name,
    version: pkg.version,
    vsixPath: path.join(paths.artifacts, `${pkg.name}-${pkg.version}.vsix`),
  };
}

async function tryGracefulShutdown(url, tokenPath) {
  let token;
  try {
    token = (await fs.readFile(tokenPath, 'utf8')).trim();
  } catch {
    return 'no-token';
  }
  if (!token) return 'no-token';
  try {
    const res = await fetch(`${url}/api/admin/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2500),
    });
    if (res.status === 200) return 'stopped';
    if (res.status === 409) return 'busy';
    return 'other';
  } catch {
    return 'offline';
  }
}

async function checkSyntax() {
  for (const rel of JS_SYNTAX_TARGETS) {
    await exec(process.execPath, ['--check', path.join(paths.repo, rel)]);
  }
  const backendDom = await fs.readFile(path.join(paths.repo, 'backend', 'browser_dom.js'));
  const mediaDom = await fs.readFile(path.join(paths.repo, 'extension', 'media', 'browser_dom.js'));
  if (!backendDom.equals(mediaDom)) {
    throw new Error('backend/browser_dom.js and extension/media/browser_dom.js are out of sync');
  }
}

async function verify() {
  console.log('1/4 Checking JavaScript syntax & browser_dom.js parity...');
  await checkSyntax();
  await stage();
  await ensureNodeModules();
  console.log('2/4 Running TypeScript typecheck...');
  await npm(['run', 'typecheck']);
  console.log('3/4 Running TypeScript/Extension tests...');
  await npm(['run', 'test']);
  console.log('4/4 Running Python backend & Playwright tests...');
  const pyEnv = {
    ...process.env,
    MUSE_AGENT_DEV_HOME: paths.home,
    PYTHONPYCACHEPREFIX: path.join(paths.cache, 'pycache'),
  };
  await exec(paths.python, [
    '-m', 'pytest',
    '-o', `cache_dir=${path.join(paths.cache, 'pytest')}`,
    `--basetemp=${path.join(paths.home, 'test-tmp')}`,
    '-q',
  ], { cwd: paths.repo, env: pyEnv });
}

async function deploy() {
  await stage();
  await ensureNodeModules();
  console.log('1/3 Packaging VSIX...');
  await npm(['run', 'package']);
  const { vsixPath } = await pkgInfo();

  if (process.platform === 'win32') {
    console.log('2/3 Installing VSIX on Windows VS Code...');
    await exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(paths.repo, 'scripts', 'install-extension.ps1')]);

    console.log('3/3 Installing VSIX on WSL (if available) & checking running backends...');
    const wslDistro = process.env.MUSE_WSL_DISTRO || 'Ubuntu';
    const wslCheck = await exec('wsl', ['-d', wslDistro, '-e', 'bash', '-c', 'ls -td "$HOME"/.vscode-server/bin/*/bin/code-server "$HOME"/.vscode-server/cli/servers/*/server/bin/code-server 2>/dev/null | head -n 1'], { capture: true, allowFailure: true });
    const serverBin = wslCheck.code === 0 ? wslCheck.stdout.trim() : '';
    if (serverBin) {
      const winPath = vsixPath.replace(/\\/g, '/');
      const wslPathRes = await exec('wsl', ['-d', wslDistro, '-e', 'wslpath', '-a', winPath], { capture: true });
      const wslVsix = wslPathRes.stdout.trim();
      await exec('wsl', ['-d', wslDistro, '-e', serverBin, '--install-extension', wslVsix, '--force']);
      const wslStop = await exec('wsl', [
        '-d', wslDistro, '-e', 'bash', '-c',
        'DATA="${MUSE_AGENT_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/MuseAgent}"; TOK="$DATA/auth-token"; [ -f "$TOK" ] || { echo no-token; exit 0; }; URL="${MUSE_AGENT_BACKEND_URL:-http://127.0.0.1:8766}"; URL="${URL%/}"; CODE=$(printf "header = \\"Authorization: Bearer %s\\"\\n" "$(tr -d "\\r\\n" < "$TOK")" | curl -sS --max-time 2 -o /dev/null -w "%{http_code}" -X POST -K - "$URL/api/admin/shutdown" || echo 000); echo "$CODE"',
      ], { capture: true, allowFailure: true });
      const code = wslStop.stdout.trim();
      if (code === '200') console.log('Stopped WSL backend gracefully.');
      else if (code === '409') console.log('WSL backend has an active run; skipped stopping it (reload after run finishes).');
      else if (code !== '000' && code !== 'no-token') console.log('Note: stop any older WSL backend manually if still running.');
    } else {
      console.log(`WSL (${wslDistro}) VS Code Server not found; skipped WSL install.`);
    }

    const winDataDir = process.env.MUSE_AGENT_DATA_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'MuseAgent');
    const winUrl = (process.env.MUSE_AGENT_BACKEND_URL || 'http://127.0.0.1:8766').replace(/\/+$/, '');
    const winStatus = await tryGracefulShutdown(winUrl, path.join(winDataDir, 'auth-token'));
    if (winStatus === 'stopped') console.log('Stopped Windows backend gracefully.');
    else if (winStatus === 'busy') console.log('Windows backend has an active run; skipped stopping it (reload after run finishes).');
    else if (winStatus === 'no-token' || winStatus === 'other') console.log('Note: stop any older Windows backend manually if still running.');
    return;
  }

  console.log('2/2 Installing VSIX locally...');
  let bin = 'code';
  if (process.platform === 'linux') {
    const cs = await exec('bash', ['-c', 'ls -td "$HOME"/.vscode-server/bin/*/bin/code-server "$HOME"/.vscode-server/cli/servers/*/server/bin/code-server 2>/dev/null | head -n 1'], { capture: true, allowFailure: true });
    if (cs.code === 0 && cs.stdout.trim()) bin = cs.stdout.trim();
  }
  await exec(bin, ['--install-extension', vsixPath, '--force']);
  const dataDir = process.env.MUSE_AGENT_DATA_DIR || (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'MuseAgent')
    : (process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, 'MuseAgent') : path.join(os.homedir(), '.local', 'share', 'MuseAgent')));
  const localStatus = await tryGracefulShutdown(
    (process.env.MUSE_AGENT_BACKEND_URL || 'http://127.0.0.1:8766').replace(/\/+$/, ''),
    path.join(dataDir, 'auth-token'),
  );
  if (localStatus === 'stopped') console.log('Stopped local backend gracefully.');
  else if (localStatus === 'busy') console.log('Local backend has an active run; skipped stopping it (reload after run finishes).');
}

async function run(command) {
  if (command === 'paths') { console.log(JSON.stringify(paths, null, 2)); return; }
  if (!commands.has(command)) throw new Error('Usage: node scripts/dev.cjs setup|build|typecheck|test|package|test:host|test:live|verify|deploy|check-syntax|paths');
  if (command === 'check-syntax') {
    await checkSyntax();
    return;
  }
  if (command === 'verify') {
    await verify();
  } else if (command === 'deploy') {
    await deploy();
  } else {
    await stage();
    if (command === 'setup') await npm(['ci']);
    else {
      await ensureNodeModules();
      await npm(['run', command]);
    }
    if (command === 'setup') await fs.copyFile(path.join(paths.extension, 'package-lock.json'), path.join(paths.extension, '.installed-lock'));
  }
  console.log('External development home: ' + paths.home);
}
if (require.main === module) run(process.argv[2] || 'build').catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { stage, run };
