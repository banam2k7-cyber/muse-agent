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

test('read_file line ranges keep the full-file sha256 and clamp bounds', async t => {
  const { root, tools } = await fixture(t);
  const text = 'one\ntwo\nthree\nfour\nfive\n';
  await fs.writeFile(path.join(root, 'r.txt'), text);
  const full = await tools.execute('read_file', { path: 'r.txt' });
  assert.equal(full.content, text); assert.equal(full.total_lines, 5); assert.equal(full.sha256, sha256(text));
  assert.equal('truncated' in full, false);
  const range = await tools.execute('read_file', { path: 'r.txt', start_line: 2, end_line: 4 });
  assert.deepEqual([range.ok, range.content, range.start_line, range.end_line, range.total_lines, range.truncated], [true, 'two\nthree\nfour', 2, 4, 5, true]);
  assert.equal(range.sha256, sha256(text));
  const startOnly = await tools.execute('read_file', { path: 'r.txt', start_line: 4 });
  assert.deepEqual([startOnly.content, startOnly.start_line, startOnly.end_line, startOnly.truncated], ['four\nfive', 4, 5, true]);
  const endOnly = await tools.execute('read_file', { path: 'r.txt', end_line: 2 });
  assert.deepEqual([endOnly.content, endOnly.start_line, endOnly.end_line, endOnly.truncated], ['one\ntwo', 1, 2, true]);
  const clamped = await tools.execute('read_file', { path: 'r.txt', start_line: 1, end_line: 999 });
  assert.deepEqual([clamped.content, clamped.end_line, clamped.truncated], ['one\ntwo\nthree\nfour\nfive', 5, false]);
  const beyond = await tools.execute('read_file', { path: 'r.txt', start_line: 6 });
  assert.deepEqual([beyond.ok, beyond.content, beyond.total_lines, beyond.truncated, beyond.sha256], [true, '', 5, true, sha256(text)]);
  for (const bad of [{ end_line: 1, start_line: 3 }, { start_line: 0 }, { end_line: 0 }, { start_line: 1.5 }, { start_line: '2' }, { end_line: -1 }]) {
    const result = await tools.execute('read_file', { path: 'r.txt', ...bad });
    assert.equal(result.ok, false, JSON.stringify(bad));
  }
  assert.match((await tools.execute('read_file', { path: 'r.txt', start_line: 3, end_line: 1 })).error, /end_line phải lớn hơn hoặc bằng start_line/);
  const edited = await tools.execute('edit_file', { path: 'r.txt', old_text: 'three', new_text: '3', expected_sha256: range.sha256 });
  assert.equal(edited.ok, true);
  assert.equal(await fs.readFile(path.join(root, 'r.txt'), 'utf8'), 'one\ntwo\n3\nfour\nfive\n');
});

test('read_file line counting handles empty files, CRLF and missing final newline', async t => {
  const { root, tools } = await fixture(t);
  await fs.writeFile(path.join(root, 'empty.txt'), '');
  const empty = await tools.execute('read_file', { path: 'empty.txt', start_line: 1 });
  assert.deepEqual([empty.ok, empty.content, empty.total_lines, empty.truncated], [true, '', 0, false]);
  await fs.writeFile(path.join(root, 'crlf.txt'), 'a\r\nb\r\nc');
  const crlf = await tools.execute('read_file', { path: 'crlf.txt', start_line: 2, end_line: 3 });
  assert.deepEqual([crlf.content, crlf.total_lines, crlf.truncated], ['b\nc', 3, true]);
});

test('edit_file mismatch returns nearby context and duplicate match lines', async t => {
  const { root, tools } = await fixture(t);
  const text = ['function a() {', '  const x = 1;', '  return x + 2;', '}', '', 'function b() {', '  return 0;', '}', ''].join('\n');
  await fs.writeFile(path.join(root, 'm.js'), text);
  const mismatch = await tools.execute('edit_file', { path: 'm.js', old_text: 'const x = 1;\n    return x + 2;', new_text: 'x', expected_sha256: sha256(text) });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.current_sha256, sha256(text));
  assert.equal(mismatch.total_lines, 8);
  assert.equal(mismatch.path, 'm.js');
  assert.equal(typeof mismatch.hint_start_line, 'number'); assert.equal(typeof mismatch.hint_end_line, 'number');
  assert.ok(mismatch.hint_start_line <= 2 && mismatch.hint_end_line >= 3);
  assert.match(mismatch.nearby_snippet, /2:   const x = 1;/);
  assert.match(mismatch.nearby_snippet, /3:   return x \+ 2;/);
  assert.ok(mismatch.nearby_snippet.length <= 1500);
  const none = await tools.execute('edit_file', { path: 'm.js', old_text: 'zzqq_unrelated_qqzz', new_text: 'x', expected_sha256: sha256(text) });
  assert.equal(none.ok, false); assert.equal('nearby_snippet' in none, false); assert.equal(none.current_sha256, sha256(text));
  const dup = 'x\ny\nx\nz\nx\n';
  await fs.writeFile(path.join(root, 'd.txt'), dup);
  const many = await tools.execute('edit_file', { path: 'd.txt', old_text: 'x', new_text: 'w', expected_sha256: sha256(dup) });
  assert.equal(many.ok, false);
  assert.deepEqual(many.match_lines, [1, 3, 5]);
  assert.equal(many.total_lines, 5);
  assert.match(many.error, /3 lần.*dòng: 1, 3, 5/);
  assert.equal(await fs.readFile(path.join(root, 'd.txt'), 'utf8'), dup);
  const all = await tools.execute('edit_file', { path: 'd.txt', old_text: 'x', new_text: 'w', replace_all: true, expected_sha256: sha256(dup) });
  assert.equal(all.ok, true); assert.equal(all.replacements, 3);
});

test('auto-diagnostics are attached after write_file and edit_file only when present', async t => {
  const calls = [];
  let mode = 'items';
  const item = { path: 'a.js', line: 1, severity: 'error', message: 'boom', source: 'ts' };
  const { root, tools } = await fixture(t, {
    getDiagnostics: async (target, rel) => {
      calls.push([target, rel]);
      if (mode === 'throw') throw new Error('lsp down');
      return mode === 'items' ? [item] : [];
    },
  });
  const written = await tools.execute('write_file', { path: 'a.js', content: 'let = ;\n', expected_sha256: null });
  assert.equal(written.ok, true); assert.equal(written.diagnostics_count, 1); assert.deepEqual(written.diagnostics, [item]);
  assert.equal(calls.length, 1); assert.equal(calls[0][1], 'a.js'); assert.equal(path.resolve(calls[0][0]), path.resolve(await fs.realpath(root), 'a.js'));
  const edited = await tools.execute('edit_file', { path: 'a.js', old_text: 'let = ;', new_text: 'let a;', expected_sha256: written.sha256 });
  assert.equal(edited.ok, true); assert.equal(edited.diagnostics_count, 1); assert.equal(calls.length, 2);
  mode = 'empty';
  const clean = await tools.execute('edit_file', { path: 'a.js', old_text: 'let a;', new_text: 'let b;', expected_sha256: edited.sha256 });
  assert.equal(clean.ok, true); assert.equal('diagnostics' in clean, false); assert.equal('diagnostics_count' in clean, false);
  mode = 'throw';
  const survived = await tools.execute('write_file', { path: 'a.js', content: 'ok\n', expected_sha256: clean.sha256 });
  assert.equal(survived.ok, true); assert.equal('diagnostics' in survived, false);
  assert.equal(await fs.readFile(path.join(root, 'a.js'), 'utf8'), 'ok\n');
  mode = 'throw';
  const edit2 = await tools.execute('edit_file', { path: 'a.js', old_text: 'ok', new_text: 'fine', expected_sha256: survived.sha256 });
  assert.equal(edit2.ok, true);
});

test('auto-diagnostics are capped at 15 and skipped for denied or failed writes', async t => {
  let calls = 0;
  const many = Array.from({ length: 40 }, (_, i) => ({ path: 'b.js', line: i + 1, severity: 'warning', message: 'w' + i }));
  const denied = await fixture(t, { confirmWrite: async () => false, getDiagnostics: async () => { calls++; return many; } });
  const result = await denied.tools.execute('write_file', { path: 'b.js', content: 'x', expected_sha256: null });
  assert.equal(result.denied, true); assert.equal(calls, 0);
  const allowed = await fixture(t, { getDiagnostics: async () => { calls++; return [...many, null, { path: 'b.js', line: 1, severity: 'info', message: 'skip' }]; } });
  const stale = await allowed.tools.execute('write_file', { path: 'b.js', content: 'x', expected_sha256: 'a'.repeat(64) });
  assert.equal(stale.ok, false); assert.equal(calls, 0);
  const ok = await allowed.tools.execute('write_file', { path: 'b.js', content: 'x', expected_sha256: null });
  assert.equal(ok.ok, true); assert.equal(calls, 1); assert.equal(ok.diagnostics_count, 15); assert.equal(ok.diagnostics.length, 15);
});
