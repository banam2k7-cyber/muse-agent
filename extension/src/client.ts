import type { AgentStart, AgentHandlers, AgentConnection, ToolCall, ToolPhase, ToolResult, TransportEvent, Acknowledgment } from './types';
import * as crypto from 'node:crypto';
import { fingerprint } from './journal';
import WebSocket from 'ws';

export function backendUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Backend phải là http://127.0.0.1:port hoặc http://localhost:port');
  return url.origin;
}

export async function request<T = Record<string, unknown>>(base: string, token: string, endpoint: string, method = 'GET', body?: unknown): Promise<T> {
  const origin = backendUrl(base);
  let response: Response;
  try {
    response = await fetch(origin + endpoint, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(65000),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error(`Hết thời gian chờ phản hồi từ backend local (${origin}).`);
    }
    if (error instanceof Error && /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(error.message)) {
      throw new Error(`Không kết nối được backend local (${origin}). Hãy kiểm tra backend hoặc bấm Kết nối lại.`);
    }
    throw error;
  }
  const raw = await response.text();
  let data: Record<string, unknown> | undefined;
  if (raw) {
    try { data = JSON.parse(raw) as Record<string, unknown>; } catch { /* Non-JSON response handled below. */ }
  }
  if (!response.ok) {
    const detail = data && data.detail !== undefined
      ? (typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail))
      : raw.trim().slice(0, 300);
    if (response.status === 401) {
      if (detail && detail.includes('Token local không hợp lệ')) {
        throw new Error(`${detail} (Kiểm tra xem cổng ${origin} có đang bị backend từ môi trường khác như Windows/WSL chiếm không, hoặc đổi museAgent.backendUrl).`);
      }
      throw new Error(detail || 'Token xác thực backend không hợp lệ (HTTP 401).');
    }
    if (response.status === 404) throw new Error(detail || 'Không tìm thấy tài nguyên trên backend (HTTP 404).');
    if (response.status === 429) throw new Error(detail || 'Quá nhiều yêu cầu tới backend (HTTP 429). Vui lòng thử lại sau.');
    throw new Error(detail ? `Lỗi backend (HTTP ${response.status}): ${detail}` : `Lỗi backend (HTTP ${response.status}).`);
  }
  if (data === undefined) throw new Error('Backend trả về dữ liệu không phải JSON hợp lệ.');
  return data as T;
}

export function connectAgent(base: string, token: string, start: AgentStart, handlers: AgentHandlers): AgentConnection {
  const clientId = start.client_id || crypto.randomUUID();
  const submissionId = start.submission_id || crypto.randomUUID();
  const aborter = new AbortController();
  let socket: WebSocket | undefined, retryTimer: NodeJS.Timeout | undefined, heartbeat: NodeJS.Timeout | undefined;
  let finished = false, detached = false, attached = false, attempt = 0, leaseRetry = 0;
  let runId = start.run_id, lastSeq = start.last_seq || 0, lastSeen = Date.now(), cancelRequested = false;
  const active = new Map<string, Promise<void>>();
  const results = new Map<string, {id: string; fingerprint: string; result: ToolResult}>();
  const claims = new Map<string, {resolve: (ack: Acknowledgment) => void; reject: (error: Error) => void; call: ToolCall}>();
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const persist = () => handlers.onCheckpoint?.({ ...start, client_id: clientId, submission_id: submissionId, run_id: runId, last_seq: lastSeq, cancel_requested: cancelRequested });
  const send = (message: unknown) => { if (socket?.readyState === WebSocket.OPEN) { socket.send(JSON.stringify(message)); return true; } return false; };
  const closeSocket = (s?: WebSocket) => {
    if (!s) return;
    if (s.readyState === WebSocket.OPEN) s.close();
    else s.terminate();
  };
  const finish = (terminal = false) => {
    if (finished) return;
    finished = true;
    aborter.abort();
    clearTimeout(retryTimer); clearInterval(heartbeat);
    for (const pending of claims.values()) pending.reject(new Error('Tác vụ đã kết thúc'));
    claims.clear();
    const s = socket;
    socket = undefined;
    closeSocket(s);
    handlers.onDone?.({ terminal }); resolveDone();
  };
  const claim = (call: ToolCall) => new Promise<Acknowledgment>((resolve, reject) => {
    claims.set(call.id, { resolve, reject, call });
    send({ type: 'tool_started', id: call.id, fingerprint: call.fingerprint });
  });
  const execute = (call: ToolCall) => {
    if (cancelRequested || detached || active.has(call.id)) return;
    if (results.has(call.id)) { send({ type: 'tool_result', ...results.get(call.id) }); return; }
    if (call.fingerprint !== fingerprint(call.tool, call.args)) { handlers.onError?.(new Error('Tool fingerprint sai')); return; }
    const phase = (value: ToolPhase) => send({ type: 'tool_phase', id: call.id, fingerprint: call.fingerprint, phase: value });
    const work = (async () => {
      let result: ToolResult;
      if (handlers.journal) result = await handlers.journal.execute(call, aborter.signal, () => claim(call), phase);
      else {
        const ack = await claim(call);
        result = ack?.previously_started ? { ok: false, unknown: true, error: 'Backend đã ghi nhận công cụ bắt đầu; không có journal để xác minh. Không chạy lại.' }
                                       : await handlers.execute!(call.tool, call.args, aborter.signal);
      }
      const response = { id: call.id, fingerprint: call.fingerprint, result };
      results.set(call.id, response);
      send({ type: 'tool_result', ...response });
    })().catch(error => {
      if (finished || aborter.signal.aborted) return;
      handlers.onError?.(error);
      const response = { id: call.id, fingerprint: call.fingerprint, result: { ok: false, unknown: true, error: error.message } };
      results.set(call.id, response); send({ type: 'tool_result', ...response });
    }).finally(() => active.delete(call.id));
    active.set(call.id, work);
  };
  const open = () => {
    if (finished || detached) return;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; }
    socket = new WebSocket(backendUrl(base).replace(/^http:/, 'ws:') + '/ws/agent', {
      headers: { Authorization: 'Bearer ' + token }, handshakeTimeout: 10000, maxPayload: 1048576,
    });
    const connection = socket;
    let lastFatalCode: string | undefined;
    connection.on('unexpected-response', (_req, res) => {
      if (connection !== socket) return;
      const code = res.statusCode ?? 0;
      res.resume();
      if (code === 401 || code === 403) {
        handlers.onError?.(new Error(`Backend từ chối xác thực (HTTP ${code}). Kiểm tra lại token local.`));
        finish(true);
      }
    });
    connection.on('open', () => {
      if (connection !== socket) return;
      lastSeen = Date.now();
      send(runId ? { type: 'resume', protocol_version: 2, run_id: runId, client_id: clientId, workspace: start.workspace, last_seq: lastSeq }
                 : { type: 'start', protocol_version: 2, prompt: start.prompt, workspace: start.workspace, provider: start.provider,
                     ...(start.mode ? { mode: start.mode } : {}),
                     ...(start.workflow ? { workflow: start.workflow } : {}),
                     ...(start.environment ? { environment: start.environment } : {}),
                     session_id: start.session_id, active_file: start.active_file, max_steps: start.max_steps,
                     ...(start.selection ? { selection: start.selection } : {}),
                     ...(start.diagnostics?.length ? { diagnostics: start.diagnostics } : {}),
                     ...(start.attached_files?.length ? { attached_files: start.attached_files } : {}),
                     ...(start.attached_images?.length ? { attached_images: start.attached_images } : {}),
                     ...(start.workspace_files?.length ? { workspace_files: start.workspace_files } : {}),
                     ...(start.project_instructions ? { project_instructions: start.project_instructions } : {}),
                     demo_language: start.demo_language,
                     client_id: clientId, submission_id: submissionId });
      clearInterval(heartbeat);
      heartbeat = setInterval(() => {
        if (connection !== socket) return;
        if (Date.now()-lastSeen > 30000) connection.terminate();
        else send({ type: 'ping' });
      }, 10000);
    });
    connection.on('message', raw => {
      if (connection !== socket) return;
      try {
        const event = JSON.parse(raw.toString()) as TransportEvent; lastSeen = Date.now();
        if (event.type === 'heartbeat') { send({ type: 'pong' }); return; }
        if (event.type === 'pong') return;
        if (event.type === 'ack') {
          if (event.for === 'tool_started') { claims.get(event.id!)?.resolve(event); claims.delete(event.id!); }
          if (event.for === 'tool_result') results.delete(event.id!);
          return;
        }
        if (event.type === 'attached') {
          if (event.protocol_version !== 2) throw new Error('Backend/extension không cùng protocol');
          attached = true;
          runId = event.run_id; attempt = 0; leaseRetry = 0; persist();
          handlers.onEvent?.({ type: 'connection', state: 'connected', message: 'Đã kết nối tác vụ.' });
          if (cancelRequested) send({ type: 'cancel' });
          else {
            for (const pending of claims.values()) send({ type: 'tool_started', id: pending.call.id, fingerprint: pending.call.fingerprint });
            for (const result of results.values()) send({ type: 'tool_result', ...result });
          }
        }
        if (event.seq && event.seq <= lastSeq) return;
        handlers.onEvent?.(event);
        if (event.seq) { lastSeq = event.seq; persist(); }
        if (event.type === 'tool_call') execute(event as ToolCall);
        if (event.type === 'error' && event.fatal) {
          const isLeaseBusy = (event.code === 'executor_busy' || /executor/i.test(event.message || '')) && Boolean(runId);
          if (isLeaseBusy) {
            lastFatalCode = 'executor_busy';
            if (leaseRetry < 3) return;
            handlers.onError?.(new Error(event.message || 'Tác vụ đang có một executor khác kết nối.'));
            finish(false);
            return;
          }
          const unrecoverableResume = Boolean(start.run_id) && !attached;
          finish(!runId || unrecoverableResume);
          return;
        }
        if (event.type === 'done') finish(true);
      } catch (error) {
        const unrecoverableResume = Boolean(start.run_id) && !attached;
        handlers.onError?.(error);
        finish(!runId || unrecoverableResume);
      }
    });
    connection.on('error', error => {
      if (connection !== socket) return;
      handlers.onEvent?.({ type: 'connection', state: 'reconnecting', message: 'Đang kết nối lại backend: ' + error.message });
    });
    connection.on('close', code => {
      if (connection !== socket) return;
      clearInterval(heartbeat);
      if (finished || detached) return;
      if (code === 1008 && lastFatalCode === 'executor_busy' && runId) {
        if (leaseRetry < 3) {
          const delay = [300, 600, 1200][leaseRetry++] + Math.random() * 100;
          handlers.onEvent?.({ type: 'connection', state: 'reconnecting', message: 'Đang chờ kết nối cũ đóng để nối lại tác vụ...' });
          retryTimer = setTimeout(open, delay);
          return;
        }
        handlers.onError?.(new Error('Tác vụ đang có một executor khác kết nối.'));
        finish(false);
        return;
      }
      if (code === 1008) {
        const unrecoverableResume = Boolean(start.run_id) && !attached;
        handlers.onError?.(new Error('Backend từ chối xác thực/protocol/executor. Không tự thử lại.'));
        finish(!runId || unrecoverableResume);
        return;
      }
      const delays = [500, 1000, 2000, 4000, 8000, 15000];
      const delay = delays[Math.min(attempt++, delays.length-1)] + Math.random()*250;
      handlers.onEvent?.({ type: 'connection', state: 'reconnecting', message: 'Mất kết nối; đang nối lại tác vụ, không chạy lại lệnh.' });
      retryTimer = setTimeout(open, delay);
    });
  };
  cancelRequested = !!start.cancel_requested;
  persist(); open();
  return {
    done,
    stop() { cancelRequested = true; aborter.abort(); persist(); send({ type: 'cancel' }); },
    detach() {
      detached = true;
      clearTimeout(retryTimer); retryTimer = undefined;
      clearInterval(heartbeat);
      const s = socket;
      socket = undefined;
      closeSocket(s);
    },
    reconnect() {
      if (finished) return;
      clearTimeout(retryTimer); retryTimer = undefined;
      clearInterval(heartbeat);
      detached = false;
      if (socket && socket.readyState === WebSocket.OPEN) return;
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        const prev = socket;
        socket = undefined;
        prev.terminate();
        retryTimer = setTimeout(open, 200);
        return;
      }
      open();
    },
    // Test-only fault injection; reconnect follows the identical production path.
    disconnect() { socket?.terminate(); },
  };
}


