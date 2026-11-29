'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { ToolJournal, fingerprint } = require('../dist/journal');
const { WorkspaceTools, sha256 } = require('../dist/tools');

test('duplicate delivery and a fresh journal return durable result without rerunning command', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-journal-'));
  let executions = 0;
  const tools = { adapter: {}, execute: async () => { executions++; await new Promise(r => setTimeout(r, 20)); return { ok: true, output: 'once' }; } };
  const args = { command: 'fixture', cwd: '.', timeout_seconds: 10 };
  const call = { id: crypto.randomUUID(), tool: 'run_command', args, fingerprint: fingerprint('run_command', args) };
  const journal = new ToolJournal(root, tools), signal = new AbortController().signal;
  const results = await Promise.all([journal.execute(call, signal, async () => {}, () => {}), journal.execute(call, signal, async () => {}, () => {})]);
  assert.deepEqual(results[0], results[1]);
  assert.equal((await new ToolJournal(root, tools).execute(call, signal, async () => { throw Error('no claim'); }, () => {})).output, 'once');
  assert.equal(executions, 1);
  await assert.rejects(journal.execute({ ...call, args: { ...args, command: 'different' } }, signal, async () => {}, () => {}));
});

test('missing local journal with a previously-started server claim executes nothing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-missing-journal-'));
  let executions = 0;
  const tools = { adapter: {}, execute: async () => { executions++; return { ok: true }; } };
  const args = { command: 'fixture', cwd: '.', timeout_seconds: 10 };
  const call = { id: crypto.randomUUID(), tool: 'run_command', args, fingerprint: fingerprint('run_command', args) };
  const result = await new ToolJournal(root, tools).execute(call, new AbortController().signal, async () => ({ previously_started: true }), () => {});
  assert.equal(result.unknown, true); assert.equal(executions, 0);
});

test('crashed command is unknown and never rerun; saved file can reconcile by actual hash', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-reconcile-'));
  const directory = path.join(root, 'journal'); await fs.mkdir(directory);
  let executions = 0;
  const tools = new WorkspaceTools(root, { confirmCommand: async () => { executions++; return true; } });
  const journal = new ToolJournal(directory, tools), signal = new AbortController().signal;
  const args = { command: 'echo must-not-run', cwd: '.', timeout_seconds: 10 };
  const call = { id: crypto.randomUUID(), tool: 'run_command', args, fingerprint: fingerprint('run_command', args) };
  await journal.save(path.join(directory, call.id + '.json'), { fingerprint: call.fingerprint, state: 'running' });
  const result = await journal.execute(call, signal, async () => {}, () => {});
  assert.equal(result.unknown, true); assert.equal(executions, 0);
  const writeArgs = { path: 'saved.js', content: 'Unicode tiếng Việt "quote" \\path\n', expected_sha256: null };
  const write = { id: crypto.randomUUID(), tool: 'write_file', args: writeArgs, fingerprint: fingerprint('write_file', writeArgs) };
  await fs.writeFile(path.join(root, 'saved.js'), writeArgs.content);
  await journal.save(path.join(directory, write.id + '.json'), { fingerprint: write.fingerprint, state: 'running' });
  const reconciled = await journal.execute(write, signal, async () => {}, () => {});
  assert.equal(reconciled.reconciled, true); assert.equal(reconciled.sha256, sha256(writeArgs.content));
});

test('read-only tools skip disk journal files while still claiming execution', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-readonly-journal-'));
  const journalDir = path.join(root, 'journal');
  let claims = 0;
  const tools = { adapter: {}, execute: async (tool, args) => ({ ok: true, tool, path: args.path }) };
  const journal = new ToolJournal(journalDir, tools);
  const signal = new AbortController().signal;
  for (const [tool, args] of [['list_files', { path: '.' }], ['read_file', { path: 'a.txt' }], ['search', { path: '.', query: 'x' }]]) {
    const call = { id: crypto.randomUUID(), tool, args, fingerprint: fingerprint(tool, args) };
    const res = await journal.execute(call, signal, async () => { claims++; return {}; }, () => {});
    assert.equal(res.ok, true);
  }
  assert.equal(claims, 3);
  await assert.rejects(fs.readdir(journalDir), { code: 'ENOENT' });
});
