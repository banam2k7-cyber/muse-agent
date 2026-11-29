'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceTools, runCommand, sha256 } = require('../dist/tools');

async function fixture(t, adapter = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-agent-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, tools: new WorkspaceTools(root, { confirmWrite: async () => true, confirmCommand: async () => true, ...adapter }) };
}

test('real files: create, read, search, edit; reject stale hashes', async t => {
  const { root, tools } = await fixture(t);
  assert.equal((await tools.execute('write_file', { path: 'src/main.js', content: 'before\n', expected_sha256: null })).ok, true);
  const read = await tools.execute('read_file', { path: 'src/main.js' });
  assert.equal(read.sha256, sha256('before\n'));
  await fs.writeFile(path.join(root, 'src/main.js'), 'user edit\n');
  const stale = await tools.execute('write_file', { path: 'src/main.js', content: 'after\n', expected_sha256: read.sha256 });
  assert.equal(stale.ok, false);
  assert.equal(await fs.readFile(path.join(root, 'src/main.js'), 'utf8'), 'user edit\n');
  assert.equal((await tools.execute('search', { query: 'user edit' })).matches.length, 1);
  const fresh = await tools.execute('read_file', { path: 'src/main.js' });
  assert.equal((await tools.execute('write_file', { path: 'src/main.js', content: 'after\n', expected_sha256: fresh.sha256 })).ok, true);
});

test('paths, secrets, junctions and overwrites are blocked', async t => {
  const { root, tools } = await fixture(t);
  for (const name of ['../outside', 'C:/Windows/test', '.env', '.git/config', '.ssh/id_rsa', 'x:stream', 'credentials.json']) {
    assert.equal((await tools.execute('write_file', { path: name, content: 'x', expected_sha256: null })).ok, false, name);
  }
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'private.txt'), 'unchanged');
  await fs.symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await tools.execute('read_file', { path: 'link/private.txt' })).ok, false);
  assert.equal((await tools.execute('write_file', { path: 'link/new.txt', content: 'x', expected_sha256: null })).ok, false);
  assert.deepEqual((await tools.execute('list_files', {})).files, []);
});

test('denied operations execute nothing and changes during approval are detected', async t => {
  const { root, tools } = await fixture(t, { confirmWrite: async () => false, confirmCommand: async () => false });
  const denied = await tools.execute('write_file', { path: 'new.js', content: 'x', expected_sha256: null });
  assert.equal(denied.denied, true);
  assert.equal((await tools.execute('run_command', { command: 'node -e "process.exit(0)"' })).denied, true);
  assert.deepEqual(await fs.readdir(root), []);
  await fs.writeFile(path.join(root, 'race.txt'), 'before');
  const racing = new WorkspaceTools(root, { confirmWrite: async () => { await fs.writeFile(path.join(root, 'race.txt'), 'user changed'); return true; } });
  assert.equal((await racing.execute('write_file', { path: 'race.txt', content: 'after', expected_sha256: sha256('before') })).ok, false);
  assert.equal(await fs.readFile(path.join(root, 'race.txt'), 'utf8'), 'user changed');
});

test('terminal success, failure, timeout, cancellation and output limits', async t => {
  const { root } = await fixture(t);
  const success = await runCommand('node -e "console.log(123)"', root, 10);
  assert.equal(success.ok, true); assert.match(success.output, /123/);
  const failure = await runCommand('node -e "process.exit(7)"', root, 10);
  assert.equal(failure.ok, false); assert.notEqual(failure.exit_code, 0);
  const timeout = await runCommand('node -e "setTimeout(()=>{},30000)"', root, 1);
  assert.equal(timeout.timed_out, true); assert.equal(timeout.ok, false);
  const aborter = new AbortController();
  const pending = runCommand('node -e "setTimeout(()=>{},30000)"', root, 10, aborter.signal);
  setTimeout(() => aborter.abort(), 200);
  assert.equal((await pending).cancelled, true);
  const large = await runCommand('node -e "console.log(\'x\'.repeat(100000))"', root, 10);
  assert.equal(large.output.length, 24000); assert.equal(large.truncated, true);
});

test('edit_file: unique patch, replace_all, ambiguity/stale-hash/approval guards', async t => {
  const { root, tools } = await fixture(t);
  const initial = 'const a = 1;\nconst b = 2;\nconst c = a + b;\n';
  await fs.writeFile(path.join(root, 'app.js'), initial, 'utf8');
  const read1 = await tools.execute('read_file', { path: 'app.js' });

  // Missing snippet fails
  const missing = await tools.execute('edit_file', { path: 'app.js', old_text: 'not here', new_text: 'x', expected_sha256: read1.sha256 });
  assert.equal(missing.ok, false);

  // Ambiguous match fails without replace_all
  const ambiguous = await tools.execute('edit_file', { path: 'app.js', old_text: 'const ', new_text: 'let ', expected_sha256: read1.sha256 });
  assert.equal(ambiguous.ok, false);

  // Unique match succeeds and preserves rest of file
  const edited = await tools.execute('edit_file', { path: 'app.js', old_text: 'const b = 2;', new_text: 'const b = 20;', expected_sha256: read1.sha256 });
  assert.equal(edited.ok, true);
  assert.equal(edited.replacements, 1);
  assert.equal(await fs.readFile(path.join(root, 'app.js'), 'utf8'), 'const a = 1;\nconst b = 20;\nconst c = a + b;\n');

  // Stale hash fails
  const stale = await tools.execute('edit_file', { path: 'app.js', old_text: 'const a = 1;', new_text: 'const a = 10;', expected_sha256: read1.sha256 });
  assert.equal(stale.ok, false);

  // replace_all succeeds with fresh hash
  const all = await tools.execute('edit_file', { path: 'app.js', old_text: 'const ', new_text: 'let ', expected_sha256: edited.sha256, replace_all: true });
  assert.equal(all.ok, true);
  assert.equal(all.replacements, 3);
  assert.equal(await fs.readFile(path.join(root, 'app.js'), 'utf8'), 'let a = 1;\nlet b = 20;\nlet c = a + b;\n');

  // Denied edit leaves file untouched
  const deniedTools = new WorkspaceTools(root, { confirmWrite: async () => false });
  const denied = await deniedTools.execute('edit_file', { path: 'app.js', old_text: 'let a = 1;', new_text: 'let a = 99;', expected_sha256: all.sha256 });
  assert.equal(denied.ok, false);
  assert.equal(denied.denied, true);
  assert.equal(await fs.readFile(path.join(root, 'app.js'), 'utf8'), 'let a = 1;\nlet b = 20;\nlet c = a + b;\n');
});

test('intra-workspace symlink/junction to .env or .git is blocked by resolve()', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-symlink-'));
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  await fs.writeFile(path.join(root, '.env'), 'SECRET=123\n', 'utf8');
  try {
    await fs.symlink(path.join(root, '.git'), path.join(root, 'git-link'), 'junction');
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Unprivileged symlink/junction creation not permitted');
      return;
    }
    throw err;
  }
  const tools = new WorkspaceTools(root, {});
  const res = await tools.execute('read_file', { path: 'git-link/HEAD' });
  assert.equal(res.ok, false);
  assert.match(res.error, /bí mật|hệ thống|bị loại/i);
});

test('dangling symlink pointing outside workspace is blocked by resolve()', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-dangling-'));
  const outside = path.join(os.tmpdir(), `muse-outside-${Date.now()}.txt`);
  try {
    await fs.symlink(outside, path.join(root, 'link-out.txt'), 'file');
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Unprivileged symlink creation not permitted');
      return;
    }
    throw err;
  }
  const tools = new WorkspaceTools(root, {});
  await assert.rejects(
    () => tools.resolve('link-out.txt'),
    /symlink|ngoài workspace/i,
  );
  await fs.rm(root, { recursive: true, force: true });
});
