'use strict';
const assert = require('node:assert/strict');
const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs/promises');
const { connectAgent, request } = require('../dist/client');
const { ToolJournal } = require('../dist/journal');

exports.run = async function () {
  const extension = vscode.extensions.getExtension('local-muse.muse-agent-trial');
  assert.ok(extension, 'Extension was loaded');
  const api = await extension.activate();
  const { connectAgent, request } = require(path.join(extension.extensionPath, 'dist/client'));
  const { ToolJournal } = require(path.join(extension.extensionPath, 'dist/journal'));
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  let agentConnection;
  const tools = api.createTools(root, { confirmWrite: async () => true, confirmCommand: async () => { if (agentConnection) setTimeout(() => agentConnection.disconnect(), 100); return true; } });
  let result = await tools.execute('write_file', { path: 'nested/host-check.js', content: 'console.log("host OK");\n', expected_sha256: null });
  assert.equal(result.ok, true, JSON.stringify(result));
  const read = await tools.execute('read_file', { path: 'nested/host-check.js' });
  assert.equal(read.ok, true);
  result = await tools.execute('write_file', { path: 'nested/host-check.js', content: 'console.log("edited OK");\n', expected_sha256: read.sha256 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(await fs.readFile(path.join(root, 'nested/host-check.js'), 'utf8'), /edited OK/);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'nested/host-check.js')));
  const userEdit = new vscode.WorkspaceEdit();
  userEdit.insert(doc.uri, new vscode.Position(0, 0), '// user unsaved\n');
  await vscode.workspace.applyEdit(userEdit);
  const conflict = await tools.execute('write_file', { path: 'nested/host-check.js', content: 'overwrite', expected_sha256: result.sha256 });
  assert.equal(conflict.ok, false);
  assert.equal(doc.isDirty, true);
  await doc.save();
  const run = await tools.execute('run_command', { command: 'node nested/host-check.js', timeout_seconds: 15 });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.match(run.output, /edited OK/);
  await vscode.commands.executeCommand('museAgent.open');
  const authToken = (await fs.readFile(process.env.MUSE_TEST_TOKEN_PATH || path.join(process.env.LOCALAPPDATA, 'MuseAgent/auth-token'), 'utf8')).trim();
  const base = process.env.MUSE_TEST_BASE || 'http://127.0.0.1:8766';
  let session, final, failure;
  const calls = [];
  const connection = connectAgent(base, authToken, { prompt: 'demo', workspace: root, provider: 'demo' }, {
    journal: new ToolJournal(path.join(root, '.test-journal'), tools),
    execute: (name, args, signal) => tools.execute(name, args, signal),
    onEvent: event => {
      if (event.type === 'session') session = event.session_id;
      if (event.type === 'tool_call') calls.push(event.tool);
      if (event.type === 'final') final = event.message;
      if (event.type === 'error') failure = event.message;
    },
    onError: error => { failure = error.message; },
  });
  agentConnection = connection;
  const watchdog = setTimeout(() => connection.stop(), 30000);
  await connection.done;
  clearTimeout(watchdog);
  assert.equal(failure, undefined);
  assert.deepEqual([...new Set(calls)], ['list_files', 'write_file', 'run_command']);
  agentConnection = undefined;
  assert.ok(final?.includes('Demo hoàn tất'), 'Agent returned a final response');
  const history = await request(base, authToken, `/api/sessions/${session}?workspace=${encodeURIComponent(root)}`);
  const results = history.events.filter(entry => entry.role === 'tool');
  assert.equal(results.length, 3);
  assert.ok(results.every(entry => entry.data.ok));
  assert.match(results[2].data.output, /file \+ terminal OK/);
  console.log('VSCODE_HOST_PASS: activation, WorkspaceEdit create/edit/save, dirty-file guard, terminal, chat command');
  console.log('AGENT_E2E_PASS: VS Code tools -> authenticated WebSocket -> FastAPI -> Demo -> real file + terminal -> SQLite history');
  for (const language of ['python', 'typescript']) {
    let demoError, demoFinal;
    const demo = connectAgent(base, authToken, { prompt: language + ' demo', workspace: root, provider: 'demo', demo_language: language }, {
      journal: new ToolJournal(path.join(root, '.test-journal'), tools),
      onEvent: event => {
        if (event.type === 'error') demoError = event.message;
        if (event.type === 'tool_result' && !event.result.ok) demoError = event.result.error || event.result.output;
        if (event.type === 'final') demoFinal = event.message;
      }, onError: error => { demoError = error.message; },
    });
    const timer = setTimeout(() => demo.stop(), 30000);
    await demo.done; clearTimeout(timer);
    assert.equal(demoError, undefined);
    assert.match(demoFinal, /Demo hoàn tất/);
    assert.ok((await fs.readFile(path.join(root, 'muse-agent-demo.' + (language === 'python' ? 'py' : 'ts')), 'utf8')).length);
    console.log('MULTILINGUAL_HOST_PASS: ' + language + ' -> VS Code WorkspaceEdit -> real runtime');
  }
  if (process.env.MUSE_TEST_BROWSER === '1') {
    const liveCalls = [];
    let liveFinal, liveFailure;
    const live = connectAgent(base, authToken, {
      workspace: root, provider: 'browser', max_steps: 8,
      prompt: 'Help with a small Python coding check in my temporary local VS Code folder. Use the JSON response format supplied by the editor. First suggest write_file to create ONLY muse-live-check.py, expected_sha256 null, exact content print("MUSE_LIVE_PYTHON_OK") followed by a newline. After the editor returns ok=true, suggest run_command with command "python muse-live-check.py", cwd ".", timeout_seconds 15. After observing exit_code 0 and MUSE_LIVE_PYTHON_OK, return a final in Vietnamese. Do not modify any other file. Use the local editor tool suggestions, as native/cloud tools cannot edit this workspace.',
    }, {
      execute: async (name, args, signal) => {
        liveCalls.push(name);
        if (name === 'write_file' && (args.path !== 'muse-live-check.py' || args.content?.trim() !== 'print("MUSE_LIVE_PYTHON_OK")')) return { ok: false, denied: true, error: 'Live test only allows the exact agreed Python file/content' };
        if (name === 'run_command' && args.command !== 'python muse-live-check.py') return { ok: false, denied: true, error: 'Live test only allows python muse-live-check.py' };
        if (!['write_file', 'run_command', 'list_files'].includes(name)) return { ok: false, denied: true, error: 'Tool not allowed in the live test' };
        return tools.execute(name, args, signal);
      },
      onEvent: event => {
        if (event.type === 'tool_call') console.log('LIVE_TOOL: ' + event.tool);
        if (event.type === 'final') liveFinal = event.message;
        if (event.type === 'error') { liveFailure = event.message; if (event.detail) console.log('LIVE_MODEL_REPLY: ' + event.detail); }
      },
      onError: error => { liveFailure = error.message; },
    });
    const liveWatchdog = setTimeout(() => live.stop(), 300000);
    await live.done;
    clearTimeout(liveWatchdog);
    assert.equal(liveFailure, undefined);
    assert.ok(liveCalls.includes('write_file'), 'Muse requested a local file write: ' + liveFinal);
    assert.ok(liveCalls.includes('run_command'), 'Muse requested a local command: ' + liveFinal);
    assert.ok(liveFinal, 'Muse returned a final response');
    assert.match(await fs.readFile(path.join(root, 'muse-live-check.py'), 'utf8'), /MUSE_LIVE_PYTHON_OK/);
    console.log('MUSE_LIVE_AGENT_PASS: real Muse -> VS Code WorkspaceEdit -> real Python command -> model final response');
    console.log('LIVE_FINAL: ' + liveFinal);
  }
};
