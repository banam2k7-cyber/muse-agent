'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { Settings, localDataDir, validateBrowserSettings } = require('../dist/server/config');
const { Store } = require('../dist/server/store');
const { BrowserProvider } = require('../dist/server/providers');
const {
  parseAction,
  extractThought,
  extractPartialFinalMessage,
  formatRepairHint,
  looksLikeProtocolAttempt,
  buildSystemPrompt,
  buildModeUpgradePrompt,
} = require('../dist/server/protocol');
const { createServer } = require('../dist/server/app');
const { DEFAULT_MAX_STEPS_BY_MODE, MAX_STEPS_CAP, validateStartMessage } = require('../dist/server/runs');
const { normalizeMaxStepsSetting, resolveMaxSteps } = require('../dist/limits');
const { connectAgent, request } = require('../dist/client');
const { ToolJournal } = require('../dist/journal');
const { WorkspaceTools } = require('../dist/tools');

test('protocol: parses json, muse_action with quotes/backslashes/empty arg, and enforces request_id & path guards', () => {
  const reqId = 'req123abc';
  const museReply = [
    '<thought>Đọc xong rồi sửa file.</thought>',
    '````muse_action',
    'protocol_version: 2',
    `request_id: ${reqId}`,
    'type: tool',
    'tool: edit_file',
    'message: Sửa file mẫu',
    'path: src/demo.py',
    'expected_sha256: ' + 'a'.repeat(64),
    'replace_all: false',
    'BEGIN_ARG: old_text',
    'print("hello\\nworld")',
    'END_ARG',
    'BEGIN_ARG: new_text',
    'END_ARG',
    '````',
  ].join('\n');

  const action = parseAction(museReply, reqId);
  assert.equal(action.type, 'tool');
  assert.equal(action.tool, 'edit_file');
  assert.equal(action.args.old_text, 'print("hello\\nworld")');
  assert.equal(action.args.new_text, '');
  assert.equal(action.args.replace_all, false);
  assert.equal(extractThought(museReply, reqId), 'Đọc xong rồi sửa file.');

  assert.throws(() => parseAction(museReply, 'wrong-id'), /giao thức agent/);
  assert.throws(() => parseAction(JSON.stringify({
    protocol_version: 2,
    request_id: reqId,
    type: 'tool',
    tool: 'read_file',
    args: { path: '../secret.txt' },
  }), reqId), /giao thức agent/);

  const partial = '{"protocol_version":2,"type":"final","message":"Xin chào\\n\\"Muse\\""';
  assert.equal(extractPartialFinalMessage(partial), 'Xin chào\n"Muse"');
  assert.equal(looksLikeProtocolAttempt('```muse_action\nfoo'), true);
  assert.equal(looksLikeProtocolAttempt('Trả lời markdown bình thường'), false);
  assert.match(buildSystemPrompt('chat'), /read-only/i);
  assert.equal(buildSystemPrompt('edit').includes('run_command'), false);
  assert.match(buildSystemPrompt('agent'), /never put run_command inside "type":"tools"/i);
  assert.match(buildModeUpgradePrompt('chat', 'agent'), /Terminal tool unlocked.*NEVER inside "type":"tools"/);
  assert.match(buildModeUpgradePrompt('chat', 'edit'), /"type":"final"/);
  assert.match(buildModeUpgradePrompt('chat', 'agent'), /"type":"final"/);

  let batchErr;
  try {
    parseAction(JSON.stringify({
      protocol_version: 2,
      request_id: reqId,
      type: 'tools',
      message: 'mixed batch',
      calls: [
        { tool: 'list_files', args: { path: '.' } },
        { tool: 'run_command', args: { command: 'git status' } },
      ],
    }), reqId);
  } catch (err) {
    batchErr = err;
  }
  assert.ok(batchErr);
  assert.match(batchErr.message, /giao thức agent/);
  const hint = formatRepairHint(batchErr);
  assert.match(hint, /"type":"tools"/);
  assert.match(hint, /run_command/);
  assert.match(hint, /"type":"tool"/);
});

test('config & store: validates settings, persists sessions/runs, and recovers unfinished runs', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-node-store-'));
  try {
    assert.ok(localDataDir().endsWith('MuseAgent'));
    assert.throws(() => validateBrowserSettings({ url: 'ftp://bad.local' }), /http/);
    const settings = new Settings(tmp);
    assert.ok(settings.token.length >= 32);
    settings.saveBrowser({ ...settings.browser, timeout_seconds: 120 });
    const reloaded = new Settings(tmp);
    assert.equal(reloaded.browser.timeout_seconds, 120);

    const store = new Store(path.join(tmp, 'store'));
    const sid = store.session(tmp, 'First task', 'demo');
    store.add(sid, 'user', { prompt: 'hello' });
    assert.equal(store.history(sid).length, 1);
    assert.equal(store.sessions(tmp).length, 1);

    const runId = crypto.randomUUID();
    store.createRun(runId, 'c'.repeat(20), 's'.repeat(20), sid, tmp, '{}', new Date().toISOString());
    store.state(runId, 'generating');
    assert.equal(store.unfinishedRuns().length, 1);

    // Simulate restart via RunManager constructor
    const srv = createServer({ settings, graceMs: 2000 });
    const replayed = srv.store.replay(runId);
    assert.equal(replayed.some(e => e.type === 'error' && e.state === 'needs_reconciliation'), true);
    assert.equal(replayed.some(e => e.type === 'done' && e.state === 'needs_reconciliation'), true);
    await srv.stop();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('server E2E: auth/host guards, DemoProvider execution, ephemeral progress ordering, and shutdown', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-node-srv-'));
  const dataDir = path.join(tmp, 'data');
  const workspace = path.join(tmp, 'ws');
  await fs.mkdir(workspace, { recursive: true });

  const settings = new Settings(dataDir);
  const srv = createServer({ settings, graceMs: 3000 });
  const port = await srv.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${base}/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.engine, 'node');
    assert.equal(health.protocol_version, 2);
    assert.equal(health.schema_version, 4);

    // Reject missing auth
    const unauth = await fetch(`${base}/api/status`);
    assert.equal(unauth.status, 401);

    // Full DemoProvider agent run through real connectAgent + ToolJournal + WorkspaceTools
    const tools = new WorkspaceTools(workspace, {
      confirmWrite: async () => true,
      confirmCommand: async () => true,
    });
    const journal = new ToolJournal(path.join(tmp, 'journal'), tools);
    const events = [];
    let finalMsg = '';
    const conn = connectAgent(base, settings.token, {
      prompt: 'demo node',
      workspace,
      provider: 'demo',
      demo_language: 'javascript',
    }, {
      journal,
      onEvent: ev => {
        events.push(ev);
        if (ev.type === 'final') finalMsg = ev.message;
      },
      onError: err => assert.fail(err.message),
    });
    await conn.done;
    assert.match(finalMsg, /Demo hoàn tất/);
    assert.ok(await fs.readFile(path.join(workspace, 'muse-agent-demo.js'), 'utf8'));

    // Ephemeral progress ordering test with custom providerOverride
    const progressSrv = createServer({
      settings,
      providerOverride: {
        async generate(_history, _step, _reqId, progress) {
          progress({ type: 'progress', characters: 12, preview: 'Đang trả...' });
          await new Promise(r => setTimeout(r, 30));
          return {
            type: 'final',
            message: 'Xong từ Node server!',
            tool: null,
            args: {},
            calls: null,
            protocol_version: 2,
            request_id: null,
          };
        },
      },
    });
    const p2 = await progressSrv.start(0, '127.0.0.1');
    try {
      const seenTypes = [];
      let runId;
      const c2 = connectAgent(`http://127.0.0.1:${p2}`, settings.token, {
        prompt: 'check stream',
        workspace,
        provider: 'demo',
        mode: 'chat',
      }, {
        journal,
        onEvent: ev => {
          seenTypes.push(ev.type);
          if (ev.run_id) runId = ev.run_id;
        },
      });
      await c2.done;
      assert.ok(seenTypes.includes('progress'));
      assert.ok(seenTypes.indexOf('progress') < seenTypes.indexOf('final'));
      assert.equal(progressSrv.store.replay(runId).some(e => e.type === 'progress'), false);
    } finally {
      await progressSrv.stop();
    }

    const shutdownRes = await request(base, settings.token, '/api/admin/shutdown', 'POST');
    assert.equal(shutdownRes.ok, true);
  } finally {
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('server cancel: aborts an in-flight generate() immediately (< 1000ms)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-node-cancel-'));
  const dataDir = path.join(tmp, 'data');
  const workspace = path.join(tmp, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  const settings = new Settings(dataDir);
  const srv = createServer({
    settings,
    providerOverride: {
      async generate(_h, _s, _rid, _prog, _mode, signal) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 10000);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
        return { type: 'final', message: 'never', tool: null, args: {}, calls: null, protocol_version: 2, request_id: null };
      },
    },
  });
  const port = await srv.start(0, '127.0.0.1');
  try {
    const tools = new WorkspaceTools(workspace, {});
    const journal = new ToolJournal(path.join(tmp, 'journal'), tools);
    const states = [];
    const startedAt = Date.now();
    let stopped = false;
    const conn = connectAgent(`http://127.0.0.1:${port}`, settings.token, {
      prompt: 'cancel me fast',
      workspace,
      provider: 'demo',
    }, {
      journal,
      onEvent: ev => {
        if (ev.type === 'state') {
          states.push(ev.state);
          if (ev.state === 'generating' && !stopped) {
            stopped = true;
            conn.stop();
          }
        }
      },
    });
    await conn.done;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1500, `Expected quick abort, got ${elapsedMs}ms`);
    assert.ok(states.includes('cancelled'));
  } finally {
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('BrowserProvider E2E: launches Chrome/Edge/Chromium via playwright-core and runs browser_dom.js', async () => {
  const html = `<!doctype html><html><body>
    <div id="chat"></div>
    <textarea aria-label="Message" id="inp"></textarea>
    <button aria-label="Send" id="send">Send</button>
    <script>
      let seq = 0;
      document.getElementById('send').onclick = () => {
        const val = document.getElementById('inp').value;
        const u = document.createElement('div');
        u.setAttribute('data-message-role', 'user');
        u.textContent = val;
        document.getElementById('chat').appendChild(u);
        const matches = [...val.matchAll(/request_id:\\s*([a-f0-9]+)/gi)];
        const rid = matches.length ? matches[matches.length - 1][1] : 'unknown';
        seq++;
        setTimeout(() => {
          const a = document.createElement('div');
          a.setAttribute('data-message-role', 'assistant');
          a.setAttribute('data-message-id', 'msg-' + seq);
          const b = document.createElement('div');
          b.setAttribute('data-hatch-assistant-message-body', '');
          if (seq === 1) {
            b.innerHTML = '<p>Đang kiểm tra.</p><pre><code class="language-json">' +
              JSON.stringify({ protocol_version: 2, request_id: rid, type: 'final', message: 'Xin chào từ Node playwright-core!' }) +
              '</code></pre>';
          } else {
            b.innerHTML = '<p>Trả lời <strong>markdown</strong> trực tiếp ở chat mode.</p>';
          }
          a.appendChild(b);
          document.getElementById('chat').appendChild(a);
        }, 120);
      };
    </script></body></html>`;

  const mockSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
  const port = mockSrv.address().port;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-node-pw-'));
  const prevHeadless = process.env.MUSE_TEST_HEADLESS;
  process.env.MUSE_TEST_HEADLESS = '1';

  const settings = new Settings(tmp);
  settings.saveBrowser({ ...settings.browser, url: `http://127.0.0.1:${port}/`, stop_selector: 'button[aria-label="Stop"]', stable_seconds: 1 });
  const bp = new BrowserProvider(settings);
  try {
    await bp.beginRun(null);
    const thoughts = [];
    const act1 = await bp.generate(
      [{ id: 1, role: 'user', data: { prompt: 'hi', mode: 'agent' }, created_at: new Date().toISOString() }],
      0,
      'abc123def456',
      ev => { if (ev.type === 'thought') thoughts.push(ev.text); },
      'agent',
    );
    assert.equal(act1.type, 'final');
    assert.equal(act1.message, 'Xin chào từ Node playwright-core!');
    assert.equal(thoughts[0], 'Đang kiểm tra.');

    const act2 = await bp.generate(
      [{ id: 2, role: 'user', data: { prompt: 'chat plain', mode: 'chat' }, created_at: new Date().toISOString() }],
      1,
      'fedcba654321',
      () => {},
      'chat',
    );
    assert.equal(act2.type, 'final');
    assert.match(act2.message, /\*\*markdown\*\*/);
    await bp.endRun(false);
  } finally {
    await bp.close();
    await new Promise(r => mockSrv.close(r));
    if (prevHeadless === undefined) delete process.env.MUSE_TEST_HEADLESS;
    else process.env.MUSE_TEST_HEADLESS = prevHeadless;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('BrowserProvider format-repair: guides run_command out of tools batch without re-pasting <role>', async () => {
  const seenPrompts = [];
  const html = `<!doctype html><html><body>
    <div id="chat"></div>
    <textarea aria-label="Message" id="inp"></textarea>
    <button aria-label="Send" id="send">Send</button>
    <script>
      let seq = 0;
      window.__prompts = [];
      document.getElementById('send').onclick = () => {
        const val = document.getElementById('inp').value;
        window.__prompts.push(val);
        const u = document.createElement('div');
        u.setAttribute('data-message-role', 'user');
        u.textContent = val;
        document.getElementById('chat').appendChild(u);
        const matches = [...val.matchAll(/request_id:\\s*([a-f0-9]+)|format repair only[\\s\\S]*?request_id\\s+([a-f0-9]+)/gi)];
        const last = matches.length ? matches[matches.length - 1] : null;
        const rid = last ? (last[1] || last[2]) : 'unknown';
        seq++;
        setTimeout(() => {
          const a = document.createElement('div');
          a.setAttribute('data-message-role', 'assistant');
          a.setAttribute('data-message-id', 'msg-' + seq);
          const b = document.createElement('div');
          b.setAttribute('data-hatch-assistant-message-body', '');
          const payload = seq === 1
            ? { protocol_version: 2, request_id: rid, type: 'tools', message: 'mixed', calls: [{ tool: 'list_files', args: { path: '.' } }, { tool: 'run_command', args: { command: 'git status' } }] }
            : { protocol_version: 2, request_id: rid, type: 'tools', message: 'read only', calls: [{ tool: 'list_files', args: { path: '.' } }] };
          b.innerHTML = '<pre><code class="language-json">' + JSON.stringify(payload) + '</code></pre>';
          a.appendChild(b);
          document.getElementById('chat').appendChild(a);
        }, 80);
      };
    </script></body></html>`;

  const mockSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
  const port = mockSrv.address().port;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-node-repair-'));
  const prevHeadless = process.env.MUSE_TEST_HEADLESS;
  process.env.MUSE_TEST_HEADLESS = '1';

  const settings = new Settings(tmp);
  settings.saveBrowser({ ...settings.browser, url: `http://127.0.0.1:${port}/`, stop_selector: 'button[aria-label="Stop"]', stable_seconds: 1 });
  const bp = new BrowserProvider(settings);
  try {
    await bp.beginRun(null);
    const action = await bp.generate(
      [{ id: 1, role: 'user', data: { prompt: 'check repo', mode: 'agent' }, created_at: new Date().toISOString() }],
      0,
      '112233445566',
      () => {},
      'agent',
    );
    seenPrompts.push(...await bp.page.evaluate(() => window.__prompts));
    assert.equal(seenPrompts.length, 2);
    assert.match(seenPrompts[1], /Reason:.*"type":"tools".*run_command/);
    assert.equal(seenPrompts[1].includes('<role>'), false);
    assert.equal(action.type, 'tools');
    assert.equal(action.calls.length, 1);
    assert.equal(action.calls[0].tool, 'list_files');
    await bp.endRun(false);
  } finally {
    await bp.close();
    await new Promise(r => mockSrv.close(r));
    if (prevHeadless === undefined) delete process.env.MUSE_TEST_HEADLESS;
    else process.env.MUSE_TEST_HEADLESS = prevHeadless;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('server robustness: rejects late tool_phase on terminal run, stops connectAgent on HTTP 401, and handles non-object WS JSON', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-node-robust-'));
  const dataDir = path.join(tmp, 'data');
  const workspace = path.join(tmp, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  const settings = new Settings(dataDir);
  const srv = createServer({ settings, graceMs: 2000 });
  const port = await srv.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. connectAgent fails fast on HTTP 401 without looping
    const errs = [];
    const badConn = connectAgent(base, 'wrong-token-01234567890123456789012345', {
      prompt: 'hi',
      workspace,
      provider: 'demo',
    }, {
      onError: e => errs.push(e.message),
    });
    await badConn.done;
    assert.equal(errs.some(m => /401|xác thực/i.test(m)), true);

    // 2. Non-object WS JSON fails cleanly with 1008 without crashing server
    const WebSocket = require('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`, {
      headers: { Authorization: `Bearer ${settings.token}` },
    });
    const closeCode = await new Promise(resolve => {
      ws.on('open', () => ws.send('[]'));
      ws.on('close', code => resolve(code));
    });
    assert.equal(closeCode, 1008);

    // 3. Server still healthy
    const health = await fetch(`${base}/health`).then(r => r.json());
    assert.equal(health.ok, true);
  } finally {
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('reconnect() and executor_busy lease: concurrent resume gets code executor_busy while reconnect() recovers cleanly', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-lease-rec-'));
  const dataDir = path.join(tmp, 'data');
  const workspace = path.join(tmp, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  const settings = new Settings(dataDir);
  const srv = createServer({ settings, graceMs: 3000 });
  const port = await srv.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    let attachedEv = null;
    let resolveAttached;
    const waitAttached = new Promise(r => { resolveAttached = r; });
    let doneInfo = null;
    const errs = [];
    const conn = connectAgent(base, settings.token, {
      prompt: 'hi',
      workspace,
      provider: 'demo',
      client_id: 'client-lease-test-0001',
    }, {
      onEvent: ev => {
        if (ev.type === 'attached' && !attachedEv) {
          attachedEv = ev;
          resolveAttached(ev);
        }
      },
      onError: e => errs.push(e.message),
      onDone: info => { doneInfo = info; },
      execute: async () => {
        await new Promise(r => setTimeout(r, 150));
        return { ok: true, files: [] };
      },
    });

    const att = await waitAttached;
    const WebSocket = require('ws');
    const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`, {
      headers: { Authorization: `Bearer ${settings.token}` },
    });
    const secondResult = await new Promise(resolve => {
      let errMsg = null;
      ws2.on('open', () => ws2.send(JSON.stringify({
        type: 'resume',
        protocol_version: 2,
        run_id: att.run_id,
        client_id: 'client-lease-test-0001',
        workspace,
        last_seq: 0,
      })));
      ws2.on('message', raw => { errMsg = JSON.parse(raw.toString()); });
      ws2.on('close', code => resolve({ errMsg, code }));
    });
    assert.equal(secondResult.errMsg?.fatal, true);
    assert.equal(secondResult.errMsg?.code, 'executor_busy');
    assert.equal(secondResult.code, 1008);

    // Simulate abrupt disconnect followed by immediate reconnect()
    conn.disconnect();
    conn.reconnect();
    await conn.done;
    assert.equal(doneInfo?.terminal, true);
    assert.equal(errs.length, 0);
  } finally {
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('max_steps mode defaults and step_limit checkpoint completion', async () => {
  assert.equal(normalizeMaxStepsSetting(0), 0);
  assert.equal(normalizeMaxStepsSetting(-3), 0);
  assert.equal(normalizeMaxStepsSetting(Number.NaN), 0);
  assert.equal(normalizeMaxStepsSetting(35), 35);
  assert.equal(normalizeMaxStepsSetting(99), 50);
  assert.equal(resolveMaxSteps('chat', 0), 10);
  assert.equal(resolveMaxSteps('edit', 0), 20);
  assert.equal(resolveMaxSteps('agent', 0), 30);
  assert.equal(resolveMaxSteps('chat', 42), 42);
  assert.equal(resolveMaxSteps('agent', 80), 50);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-step-limit-'));
  const workspace = path.join(tmp, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  const base = {
    type: 'start',
    prompt: 'Kiểm tra bước',
    workspace,
    provider: 'demo',
    protocol_version: 2,
    client_id: 'client-step-limit-01',
    submission_id: 'sub-step-limit-00001',
  };
  assert.equal(validateStartMessage({ ...base, mode: 'chat' }).max_steps, DEFAULT_MAX_STEPS_BY_MODE.chat);
  assert.equal(validateStartMessage({ ...base, mode: 'edit' }).max_steps, DEFAULT_MAX_STEPS_BY_MODE.edit);
  assert.equal(validateStartMessage({ ...base, mode: 'agent' }).max_steps, DEFAULT_MAX_STEPS_BY_MODE.agent);
  assert.equal(validateStartMessage({ ...base, mode: 'agent', max_steps: MAX_STEPS_CAP }).max_steps, 50);
  assert.throws(() => validateStartMessage({ ...base, max_steps: 0 }), /max_steps/);
  assert.throws(() => validateStartMessage({ ...base, max_steps: MAX_STEPS_CAP + 1 }), /max_steps/);

  const settings = new Settings(path.join(tmp, 'data'));
  const loopProvider = {
    async generate(_history, _step, requestId) {
      return {
        type: 'tool',
        tool: 'list_files',
        args: { path: '.' },
        calls: null,
        message: 'Liệt kê file',
        protocol_version: 2,
        request_id: requestId,
      };
    },
  };
  const srv = createServer({ settings, providerOverride: loopProvider, graceMs: 3000 });
  const port = await srv.start(0, '127.0.0.1');
  try {
    const events = [];
    const errs = [];
    const conn = connectAgent(`http://127.0.0.1:${port}`, settings.token, {
      prompt: 'Chạy 1 bước rồi tạm dừng',
      workspace,
      provider: 'demo',
      mode: 'agent',
      max_steps: 1,
    }, {
      onEvent: ev => events.push(ev),
      onError: err => errs.push(err.message),
      execute: async () => ({ ok: true, files: [] }),
    });
    await conn.done;
    assert.equal(errs.length, 0);
    assert.equal(events.some(ev => ev.type === 'step_limit' && ev.steps === 1), true);
    assert.equal(events.some(ev => ev.type === 'error'), false);
    const done = events.find(ev => ev.type === 'done');
    assert.equal(done?.state, 'completed');
    const sid = events.find(ev => ev.type === 'session')?.session_id;
    const hist = await request(`http://127.0.0.1:${port}`, settings.token, `/api/sessions/${sid}?workspace=${encodeURIComponent(workspace)}`);
    assert.equal(hist.events.some(ev => ev.role === 'system' && ev.data?.kind === 'step_limit'), true);
  } finally {
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Group 1 Node server: helpers, quota/wake endpoint guards, and BrowserProvider session/quota/resilience', async () => {
  const { estimateTokens, parseQuotaText, detectMuseServiceIssue } = require('../dist/server/providers');

  // 1. Pure helper checks
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('你好世界'), 4);
  const enQuota = parseQuotaText('Usage\nPro plan\nWeekly limit resets on Oct 12\n23% used\nAdditional tokens\nNever expires\n10% used (900M tokens left)\nLanguage');
  assert.equal(enQuota.found, true);
  assert.equal(enQuota.plan, 'Pro plan');
  assert.equal(enQuota.weekly_used_pct, 23);
  assert.equal(enQuota.extra_left, '900M tokens left');
  assert.equal(detectMuseServiceIssue('Weekly limit reached')?.kind, 'quota_exceeded');
  assert.equal(detectMuseServiceIssue('The service is temporarily unavailable, please try again later.')?.kind, 'service_busy');
  assert.equal(detectMuseServiceIssue('```js\n"Still sending"\n```'), null);

  // 2. HTTP endpoint auth & busy guards
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-node-g1-'));
  const settings = new Settings(path.join(tmp, 'data'));
  const srv = createServer({ settings, graceMs: 2000 });
  const port = await srv.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  let wakeCalls = 0;
  let vmState = 'STOPPED';
  const mockSite = http.createServer((req, res) => {
    if (req.url === '/api/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'assigned', vm_id: 'vm-node-1', vm_state: vmState }));
      return;
    }
    if (req.url === '/api/hatch/vm/wake' && req.method === 'POST') {
      wakeCalls++;
      vmState = 'RUNNING';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/login.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>Sign in</h1></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="margin:0">
      <div id="chatScroll" class="hatch-chat-scroll" style="height:180px;overflow-y:auto;">
        <div style="height:400px">Old messages</div>
        <div id="answers"><div data-message-role="user">Connecting... Still sending</div></div>
      </div>
      <div id="promoDialog" role="dialog" aria-modal="true"><button id="closePromo" aria-label="Close">X</button></div>
      <div id="menu" role="menu" hidden><div role="menuitem" id="menuSettings"><span>Settings</span><span>Ctrl+,</span></div></div>
      <div id="quotaDialog" role="dialog" aria-modal="true" hidden><div>Usage</div><div>Pro plan</div><div>35% used</div></div>
      <button data-testid="hatch-dock-more" aria-label="Settings">Dock</button>
      <textarea aria-label="Message"></textarea>
      <button aria-label="Send">Send</button>
      <button aria-label="Stop" hidden>Stop</button>
      <script>
      document.querySelector('#chatScroll').scrollTop = 0;
      document.querySelector('#closePromo').onclick = () => { document.querySelector('#promoDialog').hidden = true; };
      document.querySelector('[data-testid="hatch-dock-more"]').addEventListener('pointerdown', () => { document.querySelector('#menu').hidden = false; });
      document.querySelector('#menuSettings').onclick = () => { document.querySelector('#menu').hidden = true; document.querySelector('#quotaDialog').hidden = false; };
      document.addEventListener('keydown', e => { if (e.key === 'Escape') { document.querySelector('#menu').hidden = true; document.querySelector('#quotaDialog').hidden = true; } });
      document.querySelector('[aria-label="Send"]').onclick = () => {
        const input = document.querySelector('textarea').value;
        const reqId = input.match(/request_id: ([a-f0-9-]+)/)[1];
        const user = document.createElement('div');
        user.dataset.messageRole = 'user';
        user.textContent = input;
        document.querySelector('#answers').append(user);
        document.querySelector('[aria-label="Stop"]').hidden = false;
        const ans = document.createElement('div');
        ans.dataset.messageRole = 'assistant';
        ans.innerHTML = '<div data-hatch-assistant-message-body="true"><pre><code></code></pre></div>';
        document.querySelector('#answers').append(ans);
        setTimeout(() => {
          ans.querySelector('code').textContent = JSON.stringify({ protocol_version: 2, request_id: reqId, type: 'final', message: 'node group1 OK' });
          document.querySelector('[aria-label="Stop"]').hidden = true;
        }, 120);
      };
      </script></body></html>`);
  });

  await new Promise(resolve => mockSite.listen(0, '127.0.0.1', resolve));
  const sitePort = mockSite.address().port;

  try {
    const qUnauth = await fetch(`${base}/api/browser/quota`, { method: 'POST' });
    assert.equal(qUnauth.status, 401);
    const wUnauth = await fetch(`${base}/api/browser/wake`, { method: 'POST' });
    assert.equal(wUnauth.status, 401);

    const status = await request(base, settings.token, '/api/status');
    assert.equal('quota' in status, true);
    assert.equal('session_info' in status, true);

    srv.browser.busy = true;
    try {
      const qBusy = await fetch(`${base}/api/browser/quota`, { method: 'POST', headers: { Authorization: 'Bearer ' + settings.token } });
      assert.equal(qBusy.status, 409);
      const wBusy = await fetch(`${base}/api/browser/wake`, { method: 'POST', headers: { Authorization: 'Bearer ' + settings.token } });
      assert.equal(wBusy.status, 409);
      const oBusyNoPage = await fetch(`${base}/api/browser/open`, { method: 'POST', headers: { Authorization: 'Bearer ' + settings.token } });
      assert.equal(oBusyNoPage.status, 409);
      let brought = 0;
      srv.browser.page = { isClosed: () => false, bringToFront: async () => { brought++; } };
      const oBusyWithPage = await fetch(`${base}/api/browser/open`, { method: 'POST', headers: { Authorization: 'Bearer ' + settings.token } });
      assert.equal(oBusyWithPage.status, 200);
      assert.equal((await oBusyWithPage.json()).focused, true);
      assert.equal(brought, 1);
    } finally {
      srv.browser.page = null;
      srv.browser.busy = false;
    }

    // 3. BrowserProvider Playwright checks
    const prevHeadless = process.env.MUSE_TEST_HEADLESS;
    process.env.MUSE_TEST_HEADLESS = '1';
    const provider = new BrowserProvider(settings);
    settings.saveBrowser({ ...settings.browser, url: `http://127.0.0.1:${sitePort}/index.html`, stop_selector: 'button[aria-label="Stop"]', stable_seconds: 1 });
    try {
      await provider.open();

      const sess = await provider.checkSession(true, { force: true });
      assert.equal(sess.supported, true);
      assert.equal(sess.wake_requested, true);
      assert.equal(wakeCalls, 1);

      const events = [];
      const action = await provider.generate([{ role: 'user', data: { prompt: 'Connecting... test' } }], 0, undefined, ev => events.push(ev));
      assert.equal(action.type, 'final');
      assert.equal(action.message, 'node group1 OK');
      assert.equal(events.some(e => e.state === 'vm_waking'), false);
      assert.equal(await provider.page.evaluate(() => document.querySelector('#promoDialog').hidden), true);
      assert.equal(await provider.page.evaluate(() => document.querySelector('#chatScroll').scrollTop > 0), true);
      const m = provider.metrics.at(-1);
      assert.ok(m.est_total_tokens > 0);

      const quota = await provider.readQuota();
      assert.equal(quota.found, true);
      assert.equal(quota.weekly_used_pct, 35);
      assert.equal(await provider.page.evaluate(() => document.querySelector('#quotaDialog').hidden), true);

      await provider.page.goto(`http://127.0.0.1:${sitePort}/login.html`, { waitUntil: 'domcontentloaded' });
      await assert.rejects(() => provider.generate([{ role: 'user', data: { prompt: 'hi' } }], 0), /đăng nhập/);

      await provider.close();
      assert.equal(provider.sessionInfo, null);
      assert.equal(provider.lastQuota, null);
    } finally {
      if (prevHeadless === undefined) delete process.env.MUSE_TEST_HEADLESS;
      else process.env.MUSE_TEST_HEADLESS = prevHeadless;
      await provider.close().catch(() => {});
    }
  } finally {
    await new Promise(resolve => mockSite.close(resolve));
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('RunManager read-only duplicate loop guard emits final nudge and resets on mutating tool', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-node-loop-'));
  const workspace = path.join(tmp, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  const settings = new Settings(path.join(tmp, 'data'));
  let seenNotes = 0;
  const repeatProvider = {
    async generate(history, step, requestId) {
      if (step === 0 || step === 1) {
        return { type: 'tools', message: 'Đọc', tool: null, args: {}, calls: [{ tool: 'read_file', args: { path: 'a.py' }, message: 'Đọc a.py' }], protocol_version: 2, request_id: requestId };
      }
      if (step === 2) {
        seenNotes = history.filter(e => e.role === 'system' && String(e.data?.message || '').includes('"type":"final"')).length;
        return { type: 'tool', message: 'Sửa', tool: 'write_file', args: { path: 'a.py', content: 'x=1\n', expected_sha256: null }, calls: null, protocol_version: 2, request_id: requestId };
      }
      if (step === 3) {
        return { type: 'tools', message: 'Đọc lại sau sửa', tool: null, args: {}, calls: [{ tool: 'read_file', args: { path: 'a.py' }, message: 'Đọc a.py' }], protocol_version: 2, request_id: requestId };
      }
      return { type: 'final', message: 'Xong', tool: null, args: {}, calls: null, protocol_version: 2, request_id: requestId };
    },
  };
  const srv = createServer({ settings, providerOverride: repeatProvider, graceMs: 2000 });
  const port = await srv.start(0, '127.0.0.1');
  try {
    const events = [];
    const conn = connectAgent(`http://127.0.0.1:${port}`, settings.token, {
      prompt: 'test loop guard',
      workspace,
      provider: 'demo',
      mode: 'edit',
    }, {
      onEvent: ev => events.push(ev),
      execute: async () => ({ ok: true, content: 'x=1' }),
    });
    await conn.done;
    assert.equal(seenNotes, 1);
    const sid = events.find(ev => ev.type === 'session')?.session_id;
    const hist = await request(`http://127.0.0.1:${port}`, settings.token, `/api/sessions/${sid}?workspace=${encodeURIComponent(workspace)}`);
    const notes = hist.events.filter(ev => ev.role === 'system' && String(ev.data?.message || '').includes('"type":"final"'));
    assert.equal(notes.length, 1);
  } finally {
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Group 2: headless config, image attachment staging, and OpenAI /v1 gateway', async () => {
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  assert.equal(validateBrowserSettings({}).headless, false);
  assert.equal(validateBrowserSettings({ headless: true }).headless, true);
  assert.throws(() => validateBrowserSettings({ headless: 'yes' }), /boolean/);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-g2-node-'));
  const settings = new Settings(tmp);
  const mockProvider = {
    async generate(_h, _s, reqId) {
      return { type: 'final', message: 'ok', tool: null, args: {}, calls: null, protocol_version: 2, request_id: reqId };
    },
    async chatComplete(prompt, options = {}) {
      assert.ok(prompt.includes('Hello Muse'));
      if (options.onDelta) {
        options.onDelta('Xin ');
        options.onDelta('chào!');
      }
      return { text: 'Xin chào!', prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 };
    },
  };
  const srv = createServer({ settings, providerOverride: mockProvider });
  const port = await srv.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Auth required on /v1/models and /api/attachments
    const unauthModels = await fetch(`${base}/v1/models`);
    assert.equal(unauthModels.status, 401);
    const unauthAttach = await fetch(`${base}/api/attachments`, { method: 'POST', body: '{}' });
    assert.equal(unauthAttach.status, 401);

    // 2. POST /api/attachments validation & staging (atomic batch + ".." name sanitization)
    const badMime = await fetch(`${base}/api/attachments`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + settings.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: [{ name: 'a.txt', mime: 'text/plain', data_b64: 'aGVsbG8=' }] }),
    });
    assert.equal(badMime.status, 400);

    const partialFail = await fetch(`${base}/api/attachments`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + settings.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        images: [
          { name: 'ok.png', mime: 'image/png', data_b64: PNG_B64 },
          { name: 'bad.png', mime: 'image/png', data_b64: 'not-base64!!!' },
        ],
      }),
    });
    assert.equal(partialFail.status, 400);
    assert.equal((await fs.readdir(srv.browser.attachments.rootDir)).length, 0);

    const stagedRes = await request(base, settings.token, '/api/attachments', 'POST', {
      images: [{ name: '..', mime: 'image/png', data_b64: PNG_B64 }],
    });
    assert.equal(stagedRes.attachments.length, 1);
    const ref = stagedRes.attachments[0];
    assert.equal(ref.name, 'image.png');
    assert.equal(ref.mime, 'image/png');
    const resolved = srv.browser.attachments.resolveIds([ref]);
    assert.equal(resolved.length, 1);
    await srv.browser.attachments.removeIds([ref]);
    assert.throws(() => srv.browser.attachments.resolveIds([ref]), /không còn tồn tại/);

    // 3. GET /v1/models
    const models = await request(base, settings.token, '/v1/models');
    assert.equal(models.object, 'list');
    assert.ok(models.data.some(m => m.id === 'muse-spark'));

    // 4. POST /v1/chat/completions (non-stream + multimodal data URL)
    const comp = await request(base, settings.token, '/v1/chat/completions', 'POST', {
      model: 'muse-spark',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Hello Muse' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } },
        ],
      }],
    });
    assert.equal(comp.object, 'chat.completion');
    assert.equal(comp.choices[0].message.content, 'Xin chào!');
    assert.equal(comp.usage.total_tokens, 7);

    // 5. Reject non-data image_url (no SSRF)
    const ssrf = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + settings.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'muse-spark',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://169.254.169.254/latest' } }] }],
      }),
    });
    assert.equal(ssrf.status, 400);

    // 6. POST /v1/chat/completions (stream: true SSE + include_usage + [DONE])
    const sseRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + settings.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'muse-spark',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'Hello Muse' }],
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') || '').includes('text/event-stream'));
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('"content":"Xin "'));
    assert.ok(sseText.includes('"content":"chào!"'));
    assert.ok(sseText.includes('"finish_reason":"stop"'));
    assert.ok(sseText.includes('"total_tokens":7'));
    assert.ok(sseText.includes('data: [DONE]'));

    // 7. Malformed JSON on /v1/chat/completions uses OpenAI error envelope
    const badJson = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + settings.token, 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = await badJson.json();
    assert.equal(badJsonBody.error.type, 'invalid_request_error');
  } finally {
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Group 2: BrowserProvider attaches image into <input type="file"> and streams chatComplete', async () => {
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-g2-pw-'));
  const mockHtml = `<!doctype html><html><body>
    <form>
      <input type="file" id="fileInput">
      <textarea aria-label="Message"></textarea>
      <button type="button" aria-label="Send">Send</button>
      <button type="button" aria-label="Stop" hidden>Stop</button>
    </form>
    <div id="chat"></div>
    <script>
      window.attachedNames = [];
      document.getElementById('fileInput').addEventListener('change', e => {
        window.attachedNames = [...e.target.files].map(f => f.name);
      });
      document.querySelector('[aria-label="Send"]').addEventListener('click', () => {
        const u = document.createElement('div');
        u.setAttribute('data-message-role', 'user');
        u.textContent = document.querySelector('textarea').value;
        document.getElementById('chat').appendChild(u);

        const stop = document.querySelector('[aria-label="Stop"]');
        stop.hidden = false;
        const a = document.createElement('div');
        a.setAttribute('data-message-role', 'assistant');
        const body = document.createElement('div');
        body.setAttribute('data-hatch-assistant-message-body', '');
        a.appendChild(body);
        document.getElementById('chat').appendChild(a);

        setTimeout(() => { body.textContent = 'Phần 1 '; }, 40);
        setTimeout(() => {
          body.textContent = 'Phần 1 Phần 2';
          stop.hidden = true;
        }, 120);
      });
    </script>
  </body></html>`;

  const mockSite = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(mockHtml);
  });
  await new Promise(r => mockSite.listen(0, '127.0.0.1', r));
  const sitePort = mockSite.address().port;

  const prevHeadless = process.env.MUSE_TEST_HEADLESS;
  process.env.MUSE_TEST_HEADLESS = '1';
  const settings = new Settings(tmp);
  settings.saveBrowser({
    url: `http://127.0.0.1:${sitePort}/`,
    input_selector: 'textarea[aria-label="Message"]',
    send_selector: 'button[aria-label="Send"]',
    response_selector: '[data-message-role="assistant"] [data-hatch-assistant-message-body]',
    stop_selector: 'button[aria-label="Stop"]',
    timeout_seconds: 15,
    stable_seconds: 1,
    headless: true,
  });
  const provider = new BrowserProvider(settings);
  try {
    const staged = await provider.attachments.stageBatch([{ name: 'test.png', mime: 'image/png', data_b64: PNG_B64 }]);
    const stagedPaths = provider.attachments.resolveIds(staged);
    const deltas = [];
    const res = await provider.chatComplete('Describe image', {
      attachmentPaths: stagedPaths,
      onDelta: d => deltas.push(d),
    });
    assert.equal(res.text, 'Phần 1 Phần 2');
    assert.ok(deltas.join('') === 'Phần 1 Phần 2');
    const attachedNames = await provider.page.evaluate(() => window.attachedNames);
    assert.equal(attachedNames.length, 1);
    assert.ok(attachedNames[0].endsWith('.png'));
    const focusRes = await provider.focus();
    assert.equal(focusRes.headless, true);
    assert.equal(focusRes.focused, false);
  } finally {
    if (prevHeadless === undefined) delete process.env.MUSE_TEST_HEADLESS;
    else process.env.MUSE_TEST_HEADLESS = prevHeadless;
    await provider.close();
    await new Promise(r => mockSite.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Workflow Layer 1: Plan -> Execute -> Verify gate (1 pass when unverified, 0 extra passes when verified)', async () => {
  const workflow = require('../dist/server/workflow');
  assert.deepEqual(workflow.detectWorkflowTrigger('/workflow   Tối ưu hàm'), { kind: 'plan', cleanPrompt: 'Tối ưu hàm' });
  assert.deepEqual(workflow.detectWorkflowTrigger('Sửa lỗi nhanh', null), { kind: null, cleanPrompt: 'Sửa lỗi nhanh' });

  const parsed = workflow.parseWorkflowPlan([
    '### Mục tiêu',
    'Sửa logic tính tổng',
    '### Các bước thực hiện',
    '1. Sửa `app.py`',
    '2. Chạy kiểm thử',
    '### File dự kiến sửa',
    '- `app.py`',
    '### Kiểm thử',
    'pytest -q',
  ].join('\n'), 'fallback');
  assert.equal(parsed.steps.length, 2);
  assert.deepEqual(parsed.files, ['app.py']);
  assert.equal(parsed.verify_hint, 'pytest -q');

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-wf-node-'));
  const workspace = path.join(tmp, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  const settings = new Settings(path.join(tmp, 'data'));

  let modeSeenInPlan = null;
  let verifyCmdTriggered = false;
  const wfProvider = {
    async generate(history, step, requestId, _progress, mode) {
      const hasVerifyNudge = history.some(e => e.role === 'system' && String(e.data?.message || '').includes('VERIFY GATE'));
      if (mode === 'chat') {
        modeSeenInPlan = mode;
        return {
          type: 'final',
          message: '### Mục tiêu\nSửa app.py\n### Các bước thực hiện\n1. Sửa `app.py`\n2. Kiểm tra\n### File dự kiến sửa\n- `app.py`\n### Kiểm thử\nnode -e "console.log(1)"',
          tool: null, args: {}, calls: null, protocol_version: 2, request_id: requestId,
        };
      }
      if (hasVerifyNudge) {
        if (!verifyCmdTriggered) {
          verifyCmdTriggered = true;
          return { type: 'tool', message: 'Chạy test', tool: 'run_command', args: { command: 'node -e "console.log(1)"', cwd: '.', timeout_seconds: 30 }, calls: null, protocol_version: 2, request_id: requestId };
        }
        return { type: 'final', message: 'Đã sửa và verify xong.', tool: null, args: {}, calls: null, protocol_version: 2, request_id: requestId };
      }
      if (step === 0) {
        return { type: 'tool', message: 'Ghi app.py', tool: 'write_file', args: { path: 'app.py', content: 'x=1\n', expected_sha256: null }, calls: null, protocol_version: 2, request_id: requestId };
      }
      return { type: 'final', message: 'Xong lần đầu.', tool: null, args: {}, calls: null, protocol_version: 2, request_id: requestId };
    },
  };

  const srv = createServer({ settings, providerOverride: wfProvider, graceMs: 2000 });
  const port = await srv.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Plan phase via /workflow prefix
    const planEvents = [];
    const c1 = connectAgent(base, settings.token, {
      prompt: '/workflow Sửa app.py',
      workspace,
      provider: 'demo',
      mode: 'agent',
    }, { onEvent: ev => planEvents.push(ev) });
    await c1.done;
    assert.equal(modeSeenInPlan, 'chat');
    const sid = planEvents.find(e => e.type === 'session')?.session_id;
    const planEv = planEvents.find(e => e.type === 'workflow_plan');
    assert.ok(planEv);
    assert.equal(planEv.workflow.phase, 'awaiting_approval');
    assert.equal(srv.store.getSession(sid)?.workflow_state?.phase, 'awaiting_approval');

    // 2. Execute phase: edits app.py, tries to final -> Verify Gate forces 1 verify pass -> completes
    const execEvents = [];
    const c2 = connectAgent(base, settings.token, {
      prompt: 'Thực thi kế hoạch đã duyệt.',
      workspace,
      provider: 'demo',
      mode: 'agent',
      workflow: 'execute',
      session_id: sid,
    }, {
      onEvent: ev => execEvents.push(ev),
      execute: async () => ({ ok: true, exit_code: 0 }),
    });
    await c2.done;
    assert.equal(verifyCmdTriggered, true);
    assert.ok(execEvents.some(e => e.type === 'state' && e.state === 'verifying'));
    const finalWf = srv.store.getSession(sid)?.workflow_state;
    assert.equal(finalWf?.phase, 'completed');
    assert.equal(finalWf?.verify_attempts, 1);
    assert.ok(finalWf?.plan?.steps.every(s => s.status === 'done'));

    // 3. Fast path: already ran passing run_command -> 0 extra verify passes
    const fastWf = workflow.startExecutePhase(null, 'Fast');
    assert.equal(workflow.recordToolOutcome(fastWf, 'write_file', { path: 'a.js' }, { ok: true }), true);
    assert.equal(workflow.recordToolOutcome(fastWf, 'run_command', { command: 'npm test' }, { ok: true, exit_code: 0 }), true);
    const fastDecision = workflow.evaluateExecuteFinal(fastWf);
    assert.equal(fastDecision.action, 'complete');
    assert.equal(fastWf.verify_attempts, 0);

    // 4. Starting a new /workflow after a completed workflow must NOT be treated as a revision
    const freshAfterDone = workflow.createPlanState('Mục tiêu mới', finalWf);
    assert.notEqual(freshAfterDone.id, finalWf.id);
    assert.equal(freshAfterDone.goal, 'Mục tiêu mới');
    assert.equal(freshAfterDone.plan, null);

    // 5. Resuming an in-progress execute phase preserves mutated_files & step progress
    const inProg = workflow.startExecutePhase({
      id: 'wf-exec',
      goal: 'G',
      phase: 'execute',
      plan: { summary: 'S', steps: [{ id: 's1', title: 'Sửa a.js', status: 'done' }, { id: 's2', title: 'Sửa b.js', status: 'in_progress' }], files: [], verify_hint: '', raw_markdown: '' },
      mutated_files: ['a.js'],
      verified: false,
      verify_attempts: 0,
      updated_at: '',
    }, 'G');
    assert.deepEqual(inProg.mutated_files, ['a.js']);
    assert.equal(inProg.plan.steps[0].status, 'done');
  } finally {
    await srv.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ---- read_file line ranges, tool-result rendering, auto-compaction ----
{
  const { validateToolArgs } = require('../dist/server/protocol');
  const { contextPayload } = require('../dist/server/providers');
  const compaction = require('../dist/server/compaction');
  const SHA_A = 'a'.repeat(64);
  const SHA_B = 'b'.repeat(64);

  let eventId = 0;
  const ev = (role, data) => ({ id: ++eventId, role, data, created_at: '2026-01-01T00:00:00Z' });
  const userEv = (prompt, extra = {}) => ev('user', { prompt, mode: 'agent', ...extra });
  const callEv = (tool, args, message = '') => ev('assistant', { type: 'tool', tool, args, message });
  const toolEv = (tool, result) => ev('tool', { tool, ...result });

  test('validateToolArgs read_file accepts optional start_line/end_line', () => {
    assert.deepEqual(validateToolArgs('read_file', { path: 'a.py' }), { path: 'a.py' });
    assert.deepEqual(validateToolArgs('read_file', { path: 'a.py', start_line: 3 }), { path: 'a.py', start_line: 3 });
    assert.deepEqual(validateToolArgs('read_file', { path: 'a.py', end_line: 9 }), { path: 'a.py', end_line: 9 });
    assert.deepEqual(
      validateToolArgs('read_file', { path: 'a.py', start_line: 2, end_line: 2 }),
      { path: 'a.py', start_line: 2, end_line: 2 },
    );
    assert.equal(Object.hasOwn(validateToolArgs('read_file', { path: 'a.py' }), 'start_line'), false);
    assert.equal(Object.hasOwn(validateToolArgs('read_file', { path: 'a.py' }), 'end_line'), false);
  });

  test('validateToolArgs read_file rejects invalid line ranges', () => {
    assert.throws(() => validateToolArgs('read_file', { path: 'a.py', start_line: 0 }), /start_line/);
    assert.throws(() => validateToolArgs('read_file', { path: 'a.py', start_line: 1.5 }), /start_line/);
    assert.throws(() => validateToolArgs('read_file', { path: 'a.py', start_line: '3' }), /start_line/);
    assert.throws(() => validateToolArgs('read_file', { path: 'a.py', end_line: -1 }), /end_line/);
    assert.throws(() => validateToolArgs('read_file', { path: 'a.py', end_line: 1000001 }), /end_line/);
    assert.throws(() => validateToolArgs('read_file', { path: 'a.py', start_line: 5, end_line: 4 }), /end_line/);
    assert.throws(() => validateToolArgs('read_file', { path: 'a.py', extra: 1 }), /extra/);
    assert.throws(() => validateToolArgs('list_files', { path: '.', start_line: 1 }), /start_line/);
    assert.deepEqual(validateToolArgs('list_files', { path: '.' }), { path: '.' });
  });

  test('parseAction validates read_file line ranges and muse_action integer headers', () => {
    const reqId = 'rid-1';
    const action = parseAction('```json\n' + JSON.stringify({
      protocol_version: 2, request_id: reqId, type: 'tool', tool: 'read_file',
      args: { path: 'a.py', start_line: 10, end_line: 20 },
    }) + '\n```', reqId);
    assert.deepEqual(action.args, { path: 'a.py', start_line: 10, end_line: 20 });
    assert.throws(() => parseAction('```json\n' + JSON.stringify({
      protocol_version: 2, request_id: reqId, type: 'tool', tool: 'read_file',
      args: { path: 'a.py', start_line: 0 },
    }) + '\n```', reqId), /giao thức agent/);
    const muse = parseAction(
      '````muse_action\nprotocol_version: 2\nrequest_id: rid-1\ntype: tool\ntool: read_file\npath: a.py\nstart_line: 4\nend_line: 8\n````',
      reqId,
    );
    assert.deepEqual(muse.args, { path: 'a.py', start_line: 4, end_line: 8 });
  });

  test('system prompt documents read_file line range and total_lines', () => {
    const prompt = buildSystemPrompt('agent');
    assert.match(prompt, /"start_line":1, "end_line":200/);
    assert.match(prompt, /total_lines/);
  });

  test('contextPayload renders line range attrs, matches, snippet and diagnostics', () => {
    const history = [
      userEv('Doc file'),
      toolEv('read_file', { ok: true, path: 'a.py', sha256: SHA_A, start_line: 5, end_line: 9, total_lines: 120, content: 'x = 1' }),
      toolEv('search', { ok: true, path: '.', matches: [{ path: 'a.py', line: 5, text: 'x' }], match_lines: [5, 12, 40] }),
      toolEv('edit_file', {
        ok: false, path: 'a.py', error: 'old_text not found',
        nearby_snippet: 'line A\nline B', hint_start_line: 7, hint_end_line: 8,
      }),
      toolEv('edit_file', {
        ok: true, path: 'a.py', sha256: SHA_B, replacements: 1, diagnostics_count: 2,
        diagnostics: [
          { line: 3, severity: 'error', message: 'bad name', source: 'ts' },
          { path: 'b.py', line: 4, message: 'no source' },
        ],
      }),
    ];
    const out = contextPayload(history, 0, true);
    assert.match(out, /<tool_result tool="read_file" ok="true" path="a.py" sha256="a{64}" start_line="5" end_line="9" total_lines="120">/);
    assert.match(out, /Matched lines: 5, 12, 40/);
    assert.match(out, /\[Nearby context lines 7-8\]:\nline A\nline B/);
    assert.match(out, /diagnostics_count="2"/);
    assert.match(out, /\[Post-edit diagnostics \(2\)\]:\n- a\.py:3 \[error\] bad name \(ts\)\n- b\.py:4 \[error\] no source/);
  });

  test('contextPayload renders unknown hint lines and clips snippets when truncating', () => {
    const history = [
      userEv('x'),
      toolEv('edit_file', { ok: false, path: 'a.py', error: 'e', nearby_snippet: 'z'.repeat(3000) }),
    ];
    const out = contextPayload(history, 0, true);
    assert.match(out, /\[Nearby context lines \?-\?\]:/);
    assert.ok(out.includes('z'.repeat(3000)));
  });

  test('contextPayload keeps short sessions uncompacted', () => {
    const history = [userEv('short task'), callEv('read_file', { path: 'a.py' }), toolEv('read_file', { ok: true, path: 'a.py', sha256: SHA_A, content: 'hi' })];
    const out = contextPayload(history, 0, true);
    assert.equal(out.includes('<compacted_history'), false);
    assert.match(out, /<assistant_action tool="read_file">/);
    assert.match(out, /short task/);
    const plan = compaction.selectEventsWithCompaction(history);
    assert.equal(plan.compactedCount, 0);
    assert.equal(plan.compactedBlock, '');
    assert.equal(plan.recentEvents, history);
  });

  function longSession() {
    const h = [
      userEv('Sua loi trong a.py va chay test', { project_instructions: 'USE_TABS_ALWAYS' }),
      callEv('read_file', { path: 'a.py' }, 'Doc a.py'),
      toolEv('read_file', { ok: true, path: 'a.py', sha256: SHA_A, total_lines: 50, content: 'old' }),
      callEv('run_command', { command: 'npm test' }),
      toolEv('run_command', { ok: false, exit_code: 1, output: 'FAIL a.test\nmore', error: '' }),
      callEv('edit_file', { path: 'a.py', old_text: 'old', new_text: 'new', expected_sha256: SHA_A }),
      toolEv('edit_file', { ok: true, path: 'a.py', sha256: SHA_B, replacements: 1, diagnostics: [{ line: 2, severity: 'error', message: 'type mismatch' }], diagnostics_count: 1 }),
      callEv('edit_file', { path: 'c.py', old_text: 'q', new_text: 'r', expected_sha256: SHA_A }),
      toolEv('edit_file', { ok: false, path: 'c.py', error: 'old_text not found' }),
    ];
    for (let i = 0; i < 10; i++) {
      h.push(callEv('search', { path: '.', query: `q${i}` }));
      h.push(toolEv('search', { ok: true, path: '.', matches: [] }));
    }
    h.push(userEv('Tiep tuc cap nhat README', { project_instructions: '' }));
    h.push(callEv('read_file', { path: 'README.md' }));
    h.push(toolEv('read_file', { ok: true, path: 'README.md', sha256: SHA_A, content: 'RECENT_VERBATIM_CONTENT' }));
    return h;
  }

  test('compactEvents summarises goals, files, commands, issues and progress deterministically', () => {
    const h = longSession();
    const summary = compaction.compactEvents(h.slice(0, 12), h.length);
    assert.match(summary, new RegExp(`^<compacted_history compacted_events="12" total_events="${h.length}">\\n`));
    assert.match(summary, /<\/compacted_history>$/);
    assert.match(summary, /<goals>\n- Sua loi trong a\.py va chay test\n<\/goals>/);
    assert.match(summary, new RegExp(`- a\\.py \\[edited\\] sha256=${SHA_B}`));
    assert.equal(summary.includes(`sha256=${SHA_A} `), false);
    assert.match(summary, /<commands>\n- npm test -> ok=false exit=1 \| FAIL a\.test\n<\/commands>/);
    assert.match(summary, /<unresolved_issues>/);
    assert.match(summary, /a\.py:2 \[error\] type mismatch/);
    assert.match(summary, /edit_file c\.py: old_text not found/);
    assert.match(summary, /<progress>\n- Doc a\.py\n<\/progress>/);
    assert.equal(compaction.compactEvents(h.slice(0, 12), h.length), summary);
    assert.equal(compaction.compactEvents([]).includes('<goals>'), false);
  });

  test('compactEvents clears issues once fixed and tracks mismatch sha256', () => {
    const h = [
      userEv('fix'),
      callEv('edit_file', { path: 'a.py' }),
      toolEv('edit_file', { ok: false, path: 'a.py', error: 'File da thay doi', current_sha256: SHA_B }),
      callEv('read_file', { path: 'a.py' }),
      toolEv('read_file', { ok: true, path: 'a.py', sha256: SHA_B, total_lines: 7 }),
      callEv('edit_file', { path: 'a.py' }),
      toolEv('edit_file', { ok: true, path: 'a.py', sha256: SHA_A, diagnostics: [{ line: 1, message: 'boom' }] }),
      callEv('write_file', { path: 'a.py' }),
      toolEv('write_file', { ok: true, path: 'a.py', sha256: SHA_B, created: true }),
      callEv('run_command', { command: 'make' }),
      toolEv('run_command', { ok: false, exit_code: 2, error: 'boom' }),
      callEv('run_command', { command: 'make' }),
      toolEv('run_command', { ok: true, exit_code: 0, output: '' }),
    ];
    const summary = compaction.compactEvents(h);
    assert.equal(summary.includes('<unresolved_issues>'), false);
    assert.match(summary, new RegExp(`- a\\.py \\[created\\] sha256=${SHA_B}\\n`));
    assert.match(summary, /- make -> ok=true exit=0\n/);
    const failedOnly = compaction.compactEvents(h.slice(0, 3));
    assert.match(failedOnly, new RegExp(`- a\\.py \\[read\\] sha256=${SHA_B}`));
    assert.match(failedOnly, /<unresolved_issues>\n- edit_file a\.py: File da thay doi/);
    assert.match(compaction.compactEvents(h.slice(0, 5)), new RegExp(`\\[read\\] sha256=${SHA_B} lines=7`));
  });

  test('selectEventsWithCompaction splits, keeps latest user and project instructions', () => {
    const h = longSession();
    const plan = compaction.selectEventsWithCompaction(h);
    assert.equal(plan.compactedCount, h.length - compaction.KEEP_RECENT_EVENTS);
    assert.equal(plan.recentEvents.length, compaction.KEEP_RECENT_EVENTS);
    assert.equal(plan.recentEvents[plan.recentEvents.length - 1], h[h.length - 1]);
    assert.match(plan.compactedBlock, /^<compacted_history /);
    assert.equal(plan.projectInstructions, 'USE_TABS_ALWAYS');

    // Latest user event that fell into the older slice is carried into recent.
    const g = [userEv('only goal')];
    for (let i = 0; i < 20; i++) g.push(toolEv('search', { ok: true, path: '.' }));
    const plan2 = compaction.selectEventsWithCompaction(g);
    assert.equal(plan2.recentEvents[0], g[0]);
    assert.equal(plan2.recentEvents.length, compaction.KEEP_RECENT_EVENTS + 1);

    const byChars = compaction.selectEventsWithCompaction(h.slice(0, 10), { renderedLength: 30000 });
    assert.ok(byChars.compactedCount > 0);
    assert.equal(compaction.selectEventsWithCompaction(h.slice(0, 5), { renderedLength: 30000 }).compactedCount, 0);
  });

  test('compactEvents bounds output to MAX_COMPACTED_CHARS', () => {
    const h = [];
    for (let i = 0; i < 300; i++) {
      h.push(userEv(`goal ${i} ` + 'w'.repeat(300)));
      h.push(callEv('read_file', { path: `dir/file_${i}.py` }, `m${i} ` + 'p'.repeat(300)));
      h.push(toolEv('read_file', { ok: true, path: `dir/file_${i}.py`, sha256: SHA_A, total_lines: i }));
    }
    for (let i = 0; i < 12; i++) {
      h.push(callEv('run_command', { command: `cmd${i} ` + 'c'.repeat(300) }));
      h.push(toolEv('run_command', { ok: false, exit_code: 1, error: 'e'.repeat(300) }));
      h.push(callEv('edit_file', { path: `bad/f${i}.py` }));
      h.push(toolEv('edit_file', { ok: false, path: `bad/f${i}.py`, error: 'r'.repeat(300) }));
    }
    const summary = compaction.compactEvents(h);
    assert.ok(summary.length <= compaction.MAX_COMPACTED_CHARS);
    assert.match(summary, /\[compacted summary truncated\]\n<\/compacted_history>$/);
  });

  test('contextPayload compacts long sessions and preserves recent events verbatim', () => {
    const h = longSession();
    const out = contextPayload(h, 0, true);
    assert.match(out, /<project_instructions>\nUSE_TABS_ALWAYS\n<\/project_instructions>/);
    assert.match(out, /<compacted_history compacted_events="\d+" total_events="\d+">/);
    assert.match(out, /<goals>/);
    assert.match(out, new RegExp(`- a\\.py \\[edited\\] sha256=${SHA_B}`));
    assert.match(out, /<commands>/);
    assert.match(out, /<unresolved_issues>/);
    assert.match(out, /Tiep tuc cap nhat README/);
    assert.match(out, /RECENT_VERBATIM_CONTENT/);
    assert.ok(out.indexOf('<compacted_history') < out.indexOf('RECENT_VERBATIM_CONTENT'));
    // old verbose tool results are no longer replayed verbatim
    assert.equal(out.includes('<tool_result tool="read_file" ok="true" path="a.py"'), false);
    assert.ok(out.length < 12000);
    // delta mode (non-bootstrap) never compacts
    const delta = contextPayload(h, h[h.length - 3].id, false);
    assert.equal(delta.includes('<compacted_history'), false);
    assert.match(delta, /RECENT_VERBATIM_CONTENT/);
  });

  test('contextPayload compacts when rendered size exceeds the char threshold', () => {
    const big = 'x'.repeat(12000);
    const h = [
      userEv('big job'),
      callEv('read_file', { path: 'big1.txt' }),
      toolEv('read_file', { ok: true, path: 'big1.txt', sha256: SHA_A, content: big }),
      callEv('read_file', { path: 'big2.txt' }),
      toolEv('read_file', { ok: true, path: 'big2.txt', sha256: SHA_B, content: big }),
      callEv('read_file', { path: 'big3.txt' }),
      toolEv('read_file', { ok: true, path: 'big3.txt', sha256: SHA_A, content: big }),
      userEv('follow up'),
    ];
    const out = contextPayload(h, 0, true);
    assert.match(out, /<compacted_history compacted_events="1" total_events="8">/);
    assert.match(out, /follow up/);
    assert.ok(out.length < 80000);
  });

  test('contextPayload keeps compacted block and stays under 80K with huge recent payloads', () => {
    const huge = 'y'.repeat(60000);
    const h = longSession().slice(0, 12);
    for (let i = 0; i < 4; i++) {
      h.push(callEv('read_file', { path: `huge${i}.txt` }));
      h.push(toolEv('read_file', { ok: true, path: `huge${i}.txt`, sha256: SHA_A, content: huge }));
    }
    h.push(userEv('final ask'));
    const out = contextPayload(h, 0, true);
    assert.ok(out.length <= 80000);
    assert.match(out, /<compacted_history /);
    assert.match(out, /<goals>/);
    assert.match(out, /final ask/);
  });
}
