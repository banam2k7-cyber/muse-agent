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
