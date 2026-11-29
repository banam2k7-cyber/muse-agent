'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { WorkspaceTools } = require('../dist/tools');
const quote = value => process.platform === 'win32' ? "'" + value.replaceAll("'", "''") + "'" : "'" + value.replaceAll("'", "'\\''") + "'";
const venvPython = path.resolve(__dirname, '../../.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const compiler = path.join(path.dirname(require.resolve('typescript/package.json')), 'bin', 'tsc');
const python = file => (process.platform === 'win32' ? '& ' : '') + quote(venvPython) + ' ' + file;

test('Python: reproduce a bug, edit with hash, then execute the corrected program', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-python-'));
  const tools = new WorkspaceTools(root, { confirmWrite: async () => true, confirmCommand: async () => true });
  const buggy = 'def add(a, b):\n    return a - b\n\nassert add(2, 3) == 5\nprint("PYTHON_FIX_OK")\n';
  assert.equal((await tools.execute('write_file', { path: 'calculator.py', content: buggy, expected_sha256: null })).ok, true);
  const failure = await tools.execute('run_command', { command: python('calculator.py'), cwd: '.', timeout_seconds: 15 });
  assert.equal(failure.ok, false); assert.match(failure.output, /AssertionError/);
  const read = await tools.execute('read_file', { path: 'calculator.py' });
  assert.equal((await tools.execute('write_file', { path: 'calculator.py', content: buggy.replace('a - b', 'a + b'), expected_sha256: read.sha256 })).ok, true);
  const success = await tools.execute('run_command', { command: python('calculator.py'), cwd: '.', timeout_seconds: 15 });
  assert.equal(success.ok, true, JSON.stringify(success)); assert.match(success.output, /PYTHON_FIX_OK/);
});

test('TypeScript: compiler detects a type error; corrected source compiles and runs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-typescript-'));
  const tools = new WorkspaceTools(root, { confirmWrite: async () => true, confirmCommand: async () => true });
  const broken = 'const name: string = 42;\nconsole.log(`TYPESCRIPT_OK ${name}`);\nexport {};\n';
  assert.equal((await tools.execute('write_file', { path: 'app.ts', content: broken, expected_sha256: null })).ok, true);
  const compile = 'node ' + quote(compiler) + ' app.ts --strict --noEmitOnError --target ES2022 --module Node16 --moduleResolution Node16 --outDir build';
  const failure = await tools.execute('run_command', { command: compile, cwd: '.', timeout_seconds: 30 });
  assert.equal(failure.ok, false); assert.match(failure.output, /TS2322/);
  const read = await tools.execute('read_file', { path: 'app.ts' });
  assert.equal((await tools.execute('write_file', { path: 'app.ts', content: broken.replace('= 42', '= "typed"'), expected_sha256: read.sha256 })).ok, true);
  const compiled = await tools.execute('run_command', { command: compile, cwd: '.', timeout_seconds: 30 });
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  const result = await tools.execute('run_command', { command: 'node build/app.js', cwd: '.', timeout_seconds: 15 });
  assert.equal(result.ok, true); assert.match(result.output, /TYPESCRIPT_OK typed/);
});

test('mixed workspace: Python reads JSON, runs SQL and preserves HTML/CSS/Markdown files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-mixed-'));
  const tools = new WorkspaceTools(root, { confirmWrite: async () => true, confirmCommand: async () => true });
  const files = {
    'app.py': 'import json, sqlite3\nfrom pathlib import Path\nconfig = json.loads(Path("config.json").read_text())\ndb = sqlite3.connect(":memory:")\ndb.executescript(Path("schema.sql").read_text())\ndb.execute("INSERT INTO values_table VALUES (?)", (config["value"],))\nassert db.execute("SELECT value FROM values_table").fetchone()[0] == 7\nprint("MIXED_PROJECT_OK")\n',
    'config.json': '{"value": 7}\n', 'schema.sql': 'CREATE TABLE values_table(value INTEGER);\n',
    'index.html': '<!doctype html><link rel="stylesheet" href="style.css"><h1>Ứng dụng mẫu</h1>\n',
    'style.css': 'h1 { color: teal; }\n', 'README.md': '# Dự án nhiều loại file\nPython + SQL + JSON + HTML + CSS\n',
  };
  for (const [name, content] of Object.entries(files)) assert.equal((await tools.execute('write_file', { path: name, content, expected_sha256: null })).ok, true);
  for (const [name, content] of Object.entries(files)) assert.equal((await tools.execute('read_file', { path: name })).content, content);
  const result = await tools.execute('run_command', { command: python('app.py'), cwd: '.', timeout_seconds: 15 });
  assert.equal(result.ok, true, JSON.stringify(result)); assert.match(result.output, /MIXED_PROJECT_OK/);
  const matches = await tools.execute('search', { path: '.', query: 'values_table' });
  assert.equal(matches.ok, true); assert.ok(matches.matches.some(item => item.path === 'schema.sql'));
});
