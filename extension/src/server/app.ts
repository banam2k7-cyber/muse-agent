import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { Settings, validateBrowserSettings } from './config';
import { MAX_ATTACHMENT_BODY_BYTES } from './attachments';
import {
  buildModelsResponse,
  formatCompletionResponse,
  formatOpenAiError,
  formatStreamChunk,
  parseChatCompletionRequest,
} from './openai';
import { BrowserProvider } from './providers';
import { RunManager, type ProviderLike, validateStartMessage } from './runs';
import { Store, TERMINAL_STATES, normalizeWorkspacePath } from './store';

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fsSync.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')) as { version?: string };
    return pkg.version || '0.5.0';
  } catch {
    return '0.5.0';
  }
}

function validHost(headers: http.IncomingHttpHeaders): boolean {
  const raw = String(headers.host || '').trim().toLowerCase();
  const host = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0];
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

function validAuth(headers: http.IncomingHttpHeaders, expectedToken: string): boolean {
  const actual = Buffer.from(String(headers.authorization || ''), 'utf8');
  const expected = Buffer.from('Bearer ' + expectedToken, 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 262144): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let rejected = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        req.pause();
        reject(Object.assign(new Error('Yêu cầu quá lớn'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('JSON không hợp lệ'), { status: 400 }));
      }
    });
    req.on('error', err => {
      if (!rejected) reject(err);
    });
  });
}

function decodeWsData(rawData: unknown): string {
  if (typeof rawData === 'string') return rawData;
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8');
  if (Array.isArray(rawData)) return Buffer.concat(rawData).toString('utf8');
  if (rawData instanceof ArrayBuffer) return Buffer.from(rawData).toString('utf8');
  if (ArrayBuffer.isView(rawData)) return Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString('utf8');
  return String(rawData);
}

export interface ServerInstance {
  server: http.Server;
  settings: Settings;
  store: Store;
  browser: BrowserProvider;
  manager: RunManager;
  start(port?: number, host?: string): Promise<number>;
  stop(): Promise<void>;
}

export function createServer(options: {
  settings?: Settings;
  providerOverride?: ProviderLike;
  graceMs?: number;
  onShutdown?: () => void;
} = {}): ServerInstance {
  const settings = options.settings || new Settings();
  const store = new Store(path.join(settings.dataDir, 'store'));
  const browser = new BrowserProvider(settings);
  const manager = new RunManager(store, browser, options.providerOverride, options.graceMs);
  const version = readPackageVersion();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1048576 });

  let stopping = false;
  let stopPromise: Promise<void> | null = null;

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const method = (req.method || 'GET').toUpperCase();
      const pathname = reqUrl.pathname;

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, app: 'muse-agent-trial', version, engine: 'node', protocol_version: 2, schema_version: 4 });
        return;
      }

      if (!validHost(req.headers) || !validAuth(req.headers, settings.token)) {
        sendJson(res, 401, { detail: 'Token local không hợp lệ' });
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, {
          ok: true,
          protocol_version: 2,
          demo_languages: ['python', 'typescript', 'javascript'],
          browser: settings.browser,
          browser_open: browser.context !== null,
          browser_busy: browser.busy,
          quota: browser.lastQuota,
          session_info: browser.sessionInfo,
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/browser/config') {
        if (browser.busy) {
          sendJson(res, 409, { detail: 'Dừng tác vụ Browser trước khi đổi cấu hình' });
          return;
        }
        const body = await readJsonBody(req);
        let validated;
        try {
          validated = validateBrowserSettings(body);
        } catch (err) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { status: 400 });
        }
        await browser.close();
        settings.saveBrowser(validated);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/open') {
        if (browser.busy) {
          if (browser.page && !browser.page.isClosed()) {
            try {
              const out = await browser.focus();
              sendJson(res, 200, out);
            } catch (err) {
              throw Object.assign(err instanceof Error ? err : new Error(String(err)), { status: 400 });
            }
            return;
          }
          sendJson(res, 409, { detail: 'Browser đang chạy tác vụ' });
          return;
        }
        try {
          const out = await browser.open();
          sendJson(res, 200, out);
        } catch (err) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { status: 400 });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/probe') {
        if (browser.busy) {
          sendJson(res, 409, { detail: 'Không kiểm tra selector trong lúc agent đang chạy' });
          return;
        }
        try {
          const out = await browser.probe();
          sendJson(res, 200, out);
        } catch (err) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { status: 400 });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/quota') {
        if (browser.busy) {
          sendJson(res, 409, { detail: 'Không kiểm tra hạn mức trong lúc agent đang chạy' });
          return;
        }
        try {
          const out = await browser.readQuota();
          sendJson(res, 200, out);
        } catch (err) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { status: 400 });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/browser/wake') {
        if (browser.busy) {
          sendJson(res, 409, { detail: 'Browser đang chạy tác vụ' });
          return;
        }
        try {
          const out = await browser.wakeSession();
          sendJson(res, 200, out);
        } catch (err) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { status: 400 });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/attachments') {
        const body = await readJsonBody(req, MAX_ATTACHMENT_BODY_BYTES) as Record<string, unknown>;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { detail: 'Yêu cầu đính kèm ảnh không hợp lệ' });
          return;
        }
        try {
          const attachments = await browser.attachments.stageBatch(body.images);
          sendJson(res, 200, { ok: true, attachments });
        } catch (err) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { status: 400 });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        const workspace = reqUrl.searchParams.get('workspace') || '';
        sendJson(res, 200, store.sessions(workspace));
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/sessions/')) {
        const sessionId = decodeURIComponent(pathname.slice('/api/sessions/'.length));
        const workspace = reqUrl.searchParams.get('workspace') || '';
        const session = store.getSession(sessionId);
        if (!session || normalizeWorkspacePath(session.workspace) !== normalizeWorkspacePath(workspace)) {
          sendJson(res, 404, { detail: 'Không tìm thấy phiên trong workspace này' });
          return;
        }
        sendJson(res, 200, { session, events: store.history(sessionId) });
        return;
      }

      if (method === 'GET' && pathname === '/v1/models') {
        sendJson(res, 200, buildModelsResponse());
        return;
      }

      if (method === 'POST' && pathname === '/v1/chat/completions') {
        let body: unknown;
        try {
          body = await readJsonBody(req, MAX_ATTACHMENT_BODY_BYTES);
        } catch (err) {
          const status = (err as { status?: number }).status || 400;
          sendJson(res, status, formatOpenAiError(err instanceof Error ? err.message : String(err), 'invalid_request_error'));
          if (status === 413) res.once('finish', () => req.destroy());
          return;
        }
        let parsed;
        try {
          parsed = parseChatCompletionRequest(body);
        } catch (err) {
          sendJson(res, 400, formatOpenAiError(err instanceof Error ? err.message : String(err), 'invalid_request_error'));
          return;
        }
        const chatProvider = options.providerOverride?.chatComplete ? options.providerOverride : browser;
        if (chatProvider === browser && browser.busy) {
          sendJson(res, 409, formatOpenAiError('Browser đang chạy tác vụ khác; vui lòng thử lại sau.', 'server_error', 'browser_busy'));
          return;
        }
        const staged = await browser.attachments.stageTempDir(parsed.decodedImages);
        const completionId = 'chatcmpl-' + crypto.randomBytes(12).toString('hex');
        const created = Math.floor(Date.now() / 1000);
        try {
          if (parsed.stream) {
            const ac = new AbortController();
            res.on('close', () => {
              if (!res.writableEnded) ac.abort();
            });
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
            });
            res.write(formatStreamChunk({
              id: completionId,
              created,
              model: parsed.model,
              delta: { role: 'assistant', content: '' },
              finishReason: null,
            }));
            const result = await chatProvider.chatComplete!(parsed.prompt, {
              attachmentPaths: staged.paths,
              signal: ac.signal,
              onDelta: chunk => {
                if (chunk && !res.writableEnded) {
                  res.write(formatStreamChunk({
                    id: completionId,
                    created,
                    model: parsed.model,
                    delta: { content: chunk },
                    finishReason: null,
                  }));
                }
              },
            });
            if (!res.writableEnded) {
              res.write(formatStreamChunk({
                id: completionId,
                created,
                model: parsed.model,
                delta: {},
                finishReason: 'stop',
              }));
              if (parsed.includeUsage) {
                res.write(formatStreamChunk({
                  id: completionId,
                  created,
                  model: parsed.model,
                  usage: {
                    prompt_tokens: result.prompt_tokens,
                    completion_tokens: result.completion_tokens,
                    total_tokens: result.total_tokens,
                  },
                }));
              }
              res.write('data: [DONE]\n\n');
              res.end();
            }
          } else {
            const result = await chatProvider.chatComplete!(parsed.prompt, {
              attachmentPaths: staged.paths,
            });
            sendJson(res, 200, formatCompletionResponse({
              id: completionId,
              created,
              model: parsed.model,
              content: result.text,
              usage: {
                prompt_tokens: result.prompt_tokens,
                completion_tokens: result.completion_tokens,
                total_tokens: result.total_tokens,
              },
            }));
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (res.headersSent) {
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify(formatOpenAiError(msg, 'server_error'))}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
            }
          } else {
            sendJson(res, 502, formatOpenAiError(msg, 'server_error'));
          }
        } finally {
          if (staged.dir) {
            await fs.rm(staged.dir, { recursive: true, force: true }).catch(() => {});
          }
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/admin/shutdown') {
        if (store.activeRunCount() || browser.busy) {
          sendJson(res, 409, { detail: 'Dừng các tác vụ trước khi tắt backend' });
          return;
        }
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          if (options.onShutdown) options.onShutdown();
          else void instance.stop();
        }, 200);
        return;
      }

      sendJson(res, 404, { detail: 'Not found' });
    } catch (err) {
      const status = (err as { status?: number }).status || 500;
      if (!res.headersSent) {
        sendJson(res, status, { detail: err instanceof Error ? err.message : String(err) });
      } else if (!res.writableEnded) {
        res.end();
      }
      if (status === 413) res.once('finish', () => req.destroy());
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (reqUrl.pathname !== '/ws/agent' || !validAuth(req.headers, settings.token) || !validHost(req.headers) || req.headers.origin) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => handleWs(ws));
  });

  function handleWs(ws: WebSocket): void {
    let runId: string | null = null;
    const owner = crypto.randomUUID();
    let closed = false;
    let pumpStop = false;
    let receiveTimer: NodeJS.Timeout | undefined;
    let started = false;

    const sendWs = (payload: unknown): void => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          closed = true;
          pumpStop = true;
        }
      }
    };

    const failFatal = (msg: string, code?: string): void => {
      if (ws.readyState === WebSocket.OPEN) {
        sendWs({ type: 'error', fatal: true, ...(code ? { code } : {}), message: msg.slice(0, 2000) });
        ws.close(1008);
      }
    };

    const resetReceiveTimer = (ms: number): void => {
      if (receiveTimer) clearTimeout(receiveTimer);
      receiveTimer = setTimeout(() => {
        failFatal('Quá thời gian chờ thông điệp');
      }, ms);
    };

    const pumpEvents = async (after: number): Promise<void> => {
      if (!runId) return;
      const rt = manager.runtime(runId);
      let cursor = after;
      while (!pumpStop && !closed && ws.readyState === WebSocket.OPEN) {
        rt.changed.clear();
        for (const event of store.replay(runId, cursor)) {
          if (event.type === 'final' || event.type === 'tool_call' || event.type === 'error' || event.type === 'done') {
            while (rt.ephemeral.length) {
              sendWs(rt.ephemeral.shift());
            }
          }
          sendWs(event);
          cursor = event.seq;
          if (event.type === 'done') return;
        }
        while (rt.ephemeral.length) {
          sendWs(rt.ephemeral.shift());
        }
        const signalled = await rt.changed.wait(10000);
        if (!signalled && !pumpStop && !closed && ws.readyState === WebSocket.OPEN) {
          sendWs({ type: 'heartbeat', run_id: runId, seq: cursor });
        }
      }
    };

    resetReceiveTimer(30000);

    let msgQueue = Promise.resolve();
    const handleMessage = async (rawData: unknown) => {
      try {
        const text = decodeWsData(rawData);
        if (!started) {
          if (Buffer.byteLength(text, 'utf8') > 262144) throw new Error('Yêu cầu quá lớn');
          const parsedFirst = JSON.parse(text) as unknown;
          if (!parsedFirst || typeof parsedFirst !== 'object' || Array.isArray(parsedFirst)) {
            throw new Error('Yêu cầu phải là JSON object');
          }
          const first = parsedFirst as Record<string, unknown>;
          if (first.protocol_version !== 2) throw new Error('Protocol không tương thích. Cập nhật backend và extension lên 0.2.');
          let clientId: string;
          let workspace: string;
          let after = 0;
          if (first.type === 'start') {
            const startMsg = validateStartMessage(first);
            runId = manager.start(startMsg);
            clientId = startMsg.client_id;
            workspace = startMsg.workspace;
          } else if (first.type === 'resume') {
            runId = typeof first.run_id === 'string' && first.run_id ? first.run_id : null;
            clientId = typeof first.client_id === 'string' ? first.client_id : '';
            workspace = typeof first.workspace === 'string' ? first.workspace : '';
            after = first.last_seq === undefined ? 0 : (first.last_seq as number);
            if (!runId || !clientId || !workspace || typeof after !== 'number' || !Number.isInteger(after) || after < 0) {
              throw new Error('resume không hợp lệ');
            }
          } else {
            throw new Error('Cần start hoặc resume');
          }
          const row = manager.attach(runId, clientId, workspace, owner, after);
          started = true;
          resetReceiveTimer(35000);
          sendWs({ type: 'attached', protocol_version: 2, run_id: runId, session_id: row.session_id, state: row.status });
          const pending = manager.tool(runId);
          const alreadyReplayed = pending && store.replay(runId, after).some(ev => ev.type === 'tool_call' && ev.id === pending.id);
          if (after > 0 && pending && !alreadyReplayed && !TERMINAL_STATES.has(row.status)) {
            sendWs(pending);
          }
          if (TERMINAL_STATES.has(row.status) && after >= row.seq) {
            sendWs({ type: 'done', run_id: runId, state: row.status });
          } else {
            void pumpEvents(after).catch(err => failFatal(err instanceof Error ? err.message : String(err)));
          }
          return;
        }

        resetReceiveTimer(35000);
        if (Buffer.byteLength(text, 'utf8') > 1048576) throw new Error('Kết quả công cụ quá lớn');
        const parsedMsg = JSON.parse(text) as unknown;
        if (!parsedMsg || typeof parsedMsg !== 'object' || Array.isArray(parsedMsg)) {
          throw new Error('Thông điệp phải là JSON object');
        }
        const message = parsedMsg as Record<string, unknown>;
        const kind = message.type;
        if (kind === 'ping' || kind === 'pong') {
          if (kind === 'ping') sendWs({ type: 'pong' });
        } else if (kind === 'cancel') {
          if (runId) await manager.cancel(runId);
        } else if (kind === 'tool_started' || kind === 'tool_phase' || kind === 'tool_result') {
          if (runId) sendWs(manager.accept(runId, owner, message));
        } else {
          throw new Error('Thông điệp không hợp lệ');
        }
      } catch (err) {
        failFatal(err instanceof Error ? err.message : String(err), (err as { code?: string })?.code);
      }
    };
    ws.on('message', rawData => {
      msgQueue = msgQueue.then(() => handleMessage(rawData));
    });
    ws.on('error', () => {
      closed = true;
      pumpStop = true;
      if (receiveTimer) clearTimeout(receiveTimer);
    });

    ws.on('close', () => {
      closed = true;
      pumpStop = true;
      if (receiveTimer) clearTimeout(receiveTimer);
      if (runId && started) {
        manager.live.get(runId)?.changed.set();
        manager.detach(runId, owner);
      }
    });
  }

  const instance: ServerInstance = {
    server,
    settings,
    store,
    browser,
    manager,
    start(port = 8766, host = '127.0.0.1'): Promise<number> {
      void browser.attachments.sweepExpired();
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        });
      });
    },
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      stopping = true;
      stopPromise = (async () => {
        await manager.close();
        await browser.close();
        store.close();
        for (const client of wss.clients) {
          try { client.close(); } catch { /* ignore */ }
        }
        await new Promise<void>(resolve => {
          if (!server.listening) { resolve(); return; }
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
      })();
      return stopPromise;
    },
  };
  void stopping;
  return instance;
}
