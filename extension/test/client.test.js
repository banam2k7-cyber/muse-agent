'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { backendUrl, connectAgent, request } = require('../dist/client');
const { WebSocketServer } = require('ws');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { ToolJournal, fingerprint } = require('../dist/journal');
const { WorkspaceTools } = require('../dist/tools');

test('backend endpoints are restricted to loopback without credentials or paths', () => {
  assert.equal(backendUrl('http://127.0.0.1:8765'), 'http://127.0.0.1:8765');
  assert.equal(backendUrl('http://localhost:8765/'), 'http://localhost:8765');
  for (const value of ['https://127.0.0.1:8765', 'http://example.com', 'http://localhost:8765/v1', 'http://user:secret@localhost:8765', 'file:///x']) assert.throws(() => backendUrl(value));
});

test('request reports clear Vietnamese error when local backend is unreachable', async () => {
  const server = require('node:net').createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  await assert.rejects(
    request(`http://127.0.0.1:${port}`, 'test-token', '/health'),
    /Không kết nối được backend local/
  );
});

test('request handles non-JSON HTTP 500 and 429 errors without SyntaxError', async () => {
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    if (req.url === '/err500') { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Internal Server Error'); return; }
    res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end('Too Many Requests');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(request(base, 'test-token', '/err500'), /HTTP 500/);
    await assert.rejects(request(base, 'test-token', '/err429'), /429|Too Many Requests/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('fatal error before runId is attached completes as terminal so recovery is not stuck', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  server.on('connection', socket => {
    socket.on('message', () => {
      socket.send(JSON.stringify({ type: 'error', fatal: true, message: 'Payload rejected' }));
      socket.close(1008);
    });
  });
  let terminalFlag;
  const conn = connectAgent('http://127.0.0.1:' + server.address().port, 'test-token', { prompt: 'test', workspace: 'ws' }, {
    onDone: ({ terminal }) => { terminalFlag = terminal; },
  });
  await conn.done;
  assert.equal(terminalFlag, true);
  await new Promise(resolve => server.close(resolve));
});

test('socket cut during a real long command resumes without a second process', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-reconnect-'));
  await fs.writeFile(path.join(root, 'counter.cjs'), 'const fs=require("fs"); let n=fs.existsSync("count.txt")?Number(fs.readFileSync("count.txt")):0; fs.writeFileSync("count.txt",String(n+1)); setTimeout(()=>console.log("done"),1500);');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  const args = { command: 'node counter.cjs', cwd: '.', timeout_seconds: 10 };
  const call = { type: 'tool_call', id: crypto.randomUUID(), tool: 'run_command', args, fingerprint: fingerprint('run_command', args) };
  const runId = crypto.randomUUID(); let starts = 0, resumes = 0, cut = false;
  server.on('connection', socket => {
    const send = event => socket.send(JSON.stringify(event));
    socket.on('message', raw => {
      const message = JSON.parse(raw);
      if (['start','resume'].includes(message.type)) {
        if (message.type === 'start') starts++; else { resumes++; assert.equal(message.run_id, runId); }
        send({ type: 'attached', protocol_version: 2, run_id: runId });
        send(message.type === 'start' ? { ...call, run_id: runId, seq: 1 } : call);
      }
      if (message.type === 'tool_started') {
        send({ type: 'ack', for: 'tool_started', id: call.id });
        if (!cut) { cut = true; setTimeout(() => socket.terminate(), 100); }
      }
      if (message.type === 'tool_result') {
        assert.equal(message.result.ok, true, JSON.stringify(message.result));
        send({ type: 'ack', for: 'tool_result', id: call.id });
        send({ type: 'done', run_id: runId, seq: 2, state: 'completed' });
      }
    });
  });
  const tools = new WorkspaceTools(root, { confirmCommand: async () => true });
  const connection = connectAgent('http://127.0.0.1:' + server.address().port, 'test-token', { prompt: 'test', workspace: root }, { journal: new ToolJournal(path.join(root, 'journal'), tools), onError: error => assert.fail(error.message) });
  await connection.done;
  assert.equal(await fs.readFile(path.join(root, 'count.txt'), 'utf8'), '1');
  assert.equal(starts, 1); assert.equal(resumes, 1);
  await new Promise(resolve => server.close(resolve));
});

test('Stop while disconnected sends cancellation on resume and executes no new tool', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  const runId = crypto.randomUUID(); let executions = 0, cancels = 0, connection;
  const args = { path: '.' }, call = { type: 'tool_call', id: crypto.randomUUID(), tool: 'list_files', args, fingerprint: fingerprint('list_files', args) };
  server.on('connection', socket => {
    socket.on('message', raw => {
      const message = JSON.parse(raw);
      if (message.type === 'start') {
        socket.send(JSON.stringify({ type: 'attached', protocol_version: 2, run_id: runId }));
        setTimeout(() => { socket.terminate(); setTimeout(() => connection.stop(), 20); }, 20);
      }
      if (message.type === 'resume') {
        socket.send(JSON.stringify({ type: 'attached', protocol_version: 2, run_id: runId }));
        socket.send(JSON.stringify(call));
      }
      if (message.type === 'cancel') { cancels++; socket.send(JSON.stringify({ type: 'done', run_id: runId, seq: 1, state: 'cancelled' })); }
    });
  });
  connection = connectAgent('http://127.0.0.1:' + server.address().port, 'test-token', { prompt: 'test', workspace: 'fixture' }, { execute: async () => { executions++; return { ok: true }; } });
  await connection.done;
  assert.equal(executions, 0); assert.equal(cancels, 1);
  await new Promise(resolve => server.close(resolve));
});
