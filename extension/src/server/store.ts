import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import type { WorkflowState } from './workflow';

export const TERMINAL_STATES = new Set(['completed', 'cancelled', 'failed', 'needs_reconciliation']);

export interface SessionRecord {
  id: string;
  workspace: string;
  title: string;
  provider: string;
  created_at: string;
  updated_at: string;
  browser_url: string | null;
  context_cursor: number;
  prompt_mode?: string | null;
  workflow_state?: WorkflowState | null;
}

export interface SessionEvent {
  id: number;
  role: string;
  data: unknown;
  created_at: string;
}

export interface RunRecord {
  id: string;
  client_id: string;
  submission_id: string;
  session_id: string;
  workspace: string;
  start_data: string;
  status: string;
  seq: number;
  created_at: string;
}

export interface ToolCallRecord {
  id: string;
  run_id: string;
  data: string;
  status: 'prepared' | 'started';
  result: string | null;
}

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function assertSafeId(id: string, label: string): string {
  if (!SAFE_ID_RE.test(id)) throw new Error(`${label} không hợp lệ`);
  return id;
}

export function normalizeWorkspacePath(raw: string): string {
  const resolved = path.resolve(raw);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function atomicWriteJson(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fsSync.openSync(tmp, 'w', 0o600);
  try {
    fsSync.writeFileSync(fd, JSON.stringify(value), 'utf8');
    fsSync.fsyncSync(fd);
  } finally {
    fsSync.closeSync(fd);
  }
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 4; i++) {
    try {
      fsSync.renameSync(tmp, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === 'EPERM' || code === 'EBUSY') && i < 3) {
        Atomics.wait(waitBuf, 0, 0, 25 * (i + 1));
        continue;
      }
      try { fsSync.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }
}

function readJsonOrDefault<T>(filePath: string, fallback: T): T {
  let raw: string;
  try {
    raw = fsSync.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return fallback;
    console.error(`[Store] Failed reading ${filePath}:`, err);
    throw err;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    const corrupt = `${filePath}.corrupt.${Date.now()}`;
    try { fsSync.renameSync(filePath, corrupt); } catch { /* ignore */ }
    console.error(`[Store] Quarantined corrupt JSON ${filePath} -> ${corrupt}:`, err);
    return fallback;
  }
}

function readNdjson<T>(filePath: string): T[] {
  if (!fsSync.existsSync(filePath)) return [];
  const lines = fsSync.readFileSync(filePath, 'utf8').split('\n');
  const out: T[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // Ignore a trailing partial line if a prior process crashed mid-write.
    }
  }
  return out;
}

/** Crash-safe JSON/NDJSON local store with zero native addons. */
export class Store {
  private readonly dir: string;
  private readonly sessionsDir: string;
  private readonly runsDir: string;
  private readonly sessionsPath: string;
  private readonly runsPath: string;
  private readonly sessionsMap = new Map<string, SessionRecord>();
  private readonly runsMap = new Map<string, RunRecord>();
  private readonly toolCallsByRun = new Map<string, Map<string, ToolCallRecord>>();
  private readonly toolCallToRun = new Map<string, string>();
  private readonly eventCounters = new Map<string, number>();
  private readonly runEventsCache = new Map<string, Array<Record<string, unknown> & { seq: number; type: string }>>();

  constructor(dir: string) {
    this.dir = path.resolve(dir);
    this.sessionsDir = path.join(this.dir, 'sessions');
    this.runsDir = path.join(this.dir, 'runs');
    this.sessionsPath = path.join(this.dir, 'sessions.json');
    this.runsPath = path.join(this.dir, 'runs.json');
    fsSync.mkdirSync(this.sessionsDir, { recursive: true });
    fsSync.mkdirSync(this.runsDir, { recursive: true });

    const savedSessions = readJsonOrDefault<SessionRecord[]>(this.sessionsPath, []);
    for (const s of savedSessions) this.sessionsMap.set(s.id, s);

    const savedRuns = readJsonOrDefault<RunRecord[]>(this.runsPath, []);
    let seqReconciled = false;
    for (const r of savedRuns) {
      const events = readNdjson<Record<string, unknown> & { seq: number; type: string }>(this.runEventsFile(r.id));
      if (events.length) {
        const maxSeq = events[events.length - 1].seq;
        if (typeof maxSeq === 'number' && maxSeq > r.seq) {
          r.seq = maxSeq;
          seqReconciled = true;
        }
        this.runEventsCache.set(r.id, events);
      }
      this.runsMap.set(r.id, r);
      const tools = readJsonOrDefault<ToolCallRecord[]>(this.toolsFile(r.id), []);
      if (tools.length) {
        const m = new Map<string, ToolCallRecord>();
        for (const tc of tools) {
          m.set(tc.id, tc);
          this.toolCallToRun.set(tc.id, r.id);
        }
        this.toolCallsByRun.set(r.id, m);
      }
    }
    if (seqReconciled) this.saveRuns();
    this.pruneOldRuns();
  }

  private sessionFile(sessionId: string): string {
    return path.join(this.sessionsDir, `${assertSafeId(sessionId, 'session_id')}.ndjson`);
  }

  private runEventsFile(runId: string): string {
    return path.join(this.runsDir, `${assertSafeId(runId, 'run_id')}.ndjson`);
  }

  private toolsFile(runId: string): string {
    return path.join(this.runsDir, `${assertSafeId(runId, 'run_id')}.tools.json`);
  }

  private saveSessions(): void {
    atomicWriteJson(this.sessionsPath, [...this.sessionsMap.values()]);
  }

  private saveRuns(): void {
    atomicWriteJson(this.runsPath, [...this.runsMap.values()]);
  }

  private saveRunTools(runId: string): void {
    const map = this.toolCallsByRun.get(runId);
    atomicWriteJson(this.toolsFile(runId), map ? [...map.values()] : []);
  }

  private pruneOldRuns(maxAgeDays = 14, keepRecent = 50): void {
    const cutoffMs = Date.now() - maxAgeDays * 24 * 3600 * 1000;
    const terminalRuns = [...this.runsMap.values()]
      .filter(r => TERMINAL_STATES.has(r.status))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    let changed = false;
    terminalRuns.forEach((r, idx) => {
      const ts = Date.parse(r.created_at);
      if (idx >= keepRecent || (Number.isFinite(ts) && ts < cutoffMs)) {
        this.runsMap.delete(r.id);
        this.runEventsCache.delete(r.id);
        const tools = this.toolCallsByRun.get(r.id);
        if (tools) {
          for (const cid of tools.keys()) this.toolCallToRun.delete(cid);
          this.toolCallsByRun.delete(r.id);
        }
        for (const f of [this.runEventsFile(r.id), this.toolsFile(r.id)]) {
          try { fsSync.unlinkSync(f); } catch { /* ignore */ }
        }
        changed = true;
      }
    });
    if (changed) this.saveRuns();
  }

  session(workspace: string, title: string, provider: string, sessionId?: string | null): string {
    const now = new Date().toISOString();
    const normWs = normalizeWorkspacePath(workspace);
    if (sessionId) {
      const row = this.sessionsMap.get(sessionId);
      if (!row || normalizeWorkspacePath(row.workspace) !== normWs || row.provider !== provider) {
        throw new Error('Phiên không thuộc workspace hoặc provider hiện tại');
      }
      row.updated_at = now;
      this.saveSessions();
      return sessionId;
    }
    const id = crypto.randomUUID();
    this.sessionsMap.set(id, {
      id,
      workspace: normWs,
      title: title.slice(0, 100),
      provider,
      created_at: now,
      updated_at: now,
      browser_url: null,
      context_cursor: 0,
      prompt_mode: null,
      workflow_state: null,
    });
    this.saveSessions();
    return id;
  }

  add(sessionId: string, role: string, data: unknown): void {
    const now = new Date().toISOString();
    let nextId = this.eventCounters.get(sessionId);
    if (nextId === undefined) {
      const existing = readNdjson<SessionEvent>(this.sessionFile(sessionId));
      nextId = existing.length ? existing[existing.length - 1].id : 0;
    }
    nextId += 1;
    this.eventCounters.set(sessionId, nextId);
    const entry: SessionEvent = { id: nextId, role, data, created_at: now };
    fsSync.appendFileSync(this.sessionFile(sessionId), JSON.stringify(entry) + '\n', 'utf8');
    const sess = this.sessionsMap.get(sessionId);
    if (sess) {
      sess.updated_at = now;
      this.saveSessions();
    }
  }

  history(sessionId: string, limit = 150): SessionEvent[] {
    const rows = readNdjson<SessionEvent>(this.sessionFile(sessionId));
    return rows.slice(-limit);
  }

  sessions(workspace: string): SessionRecord[] {
    const normWs = normalizeWorkspacePath(workspace);
    return [...this.sessionsMap.values()]
      .filter(s => normalizeWorkspacePath(s.workspace) === normWs)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 50);
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.sessionsMap.get(sessionId);
    return row ? { ...row } : null;
  }

  setWorkflowState(sessionId: string, state: WorkflowState | null): void {
    const row = this.sessionsMap.get(sessionId);
    if (row) {
      row.workflow_state = state;
      row.updated_at = new Date().toISOString();
      this.saveSessions();
    }
  }

  thread(sessionId: string, url: string, cursor: number, promptMode?: string | null): void {
    const row = this.sessionsMap.get(sessionId);
    if (row) {
      row.browser_url = url;
      row.context_cursor = cursor;
      if (promptMode !== undefined) row.prompt_mode = promptMode;
      this.saveSessions();
    }
  }

  emit<T extends Record<string, unknown>>(runId: string, event: T): T & { run_id: string; seq: number } {
    const row = this.runsMap.get(runId);
    if (!row) throw new Error(`Run không tồn tại: ${runId}`);
    row.seq += 1;
    const enriched = { ...event, run_id: runId, seq: row.seq };
    fsSync.appendFileSync(this.runEventsFile(runId), JSON.stringify(enriched) + '\n', 'utf8');
    let cached = this.runEventsCache.get(runId);
    if (!cached) {
      cached = readNdjson<Record<string, unknown> & { seq: number; type: string }>(this.runEventsFile(runId));
      this.runEventsCache.set(runId, cached);
    } else {
      cached.push(enriched as unknown as Record<string, unknown> & { seq: number; type: string });
    }
    this.saveRuns();
    return enriched;
  }

  run(runId: string): RunRecord | null {
    const row = this.runsMap.get(runId);
    return row ? { ...row } : null;
  }

  replay(runId: string, after = 0): Array<Record<string, unknown> & { seq: number; type: string }> {
    let cached = this.runEventsCache.get(runId);
    if (!cached) {
      cached = readNdjson<Record<string, unknown> & { seq: number; type: string }>(this.runEventsFile(runId));
      if (cached.length) this.runEventsCache.set(runId, cached);
    }
    return cached.filter(ev => ev.seq > after);
  }

  state(runId: string, status: string): void {
    const row = this.runsMap.get(runId);
    if (row) {
      row.status = status;
      this.saveRuns();
      if (TERMINAL_STATES.has(status) && this.runsMap.size > 60) {
        this.pruneOldRuns();
      }
    }
  }

  activeRunCount(): number {
    let count = 0;
    for (const r of this.runsMap.values()) {
      if (!TERMINAL_STATES.has(r.status)) count++;
    }
    return count;
  }

  unfinishedRuns(): RunRecord[] {
    return [...this.runsMap.values()].filter(r => !TERMINAL_STATES.has(r.status)).map(r => ({ ...r }));
  }

  findSubmission(clientId: string, submissionId: string): RunRecord | null {
    for (const r of this.runsMap.values()) {
      if (r.client_id === clientId && r.submission_id === submissionId) return { ...r };
    }
    return null;
  }

  activeWorkspaceRun(workspace: string): RunRecord | null {
    for (const r of this.runsMap.values()) {
      if (r.workspace === workspace && !TERMINAL_STATES.has(r.status)) return { ...r };
    }
    return null;
  }

  createRun(
    runId: string,
    clientId: string,
    submissionId: string,
    sessionId: string,
    workspace: string,
    startDataJson: string,
    createdAt: string,
  ): void {
    this.runsMap.set(runId, {
      id: runId,
      client_id: clientId,
      submission_id: submissionId,
      session_id: sessionId,
      workspace,
      start_data: startDataJson,
      status: 'queued',
      seq: 0,
      created_at: createdAt,
    });
    this.saveRuns();
  }

  insertToolCall(callId: string, runId: string, dataJson: string): void {
    let map = this.toolCallsByRun.get(runId);
    if (!map) {
      map = new Map();
      this.toolCallsByRun.set(runId, map);
    }
    map.set(callId, { id: callId, run_id: runId, data: dataJson, status: 'prepared', result: null });
    this.toolCallToRun.set(callId, runId);
    this.saveRunTools(runId);
  }

  pendingToolCall(runId: string): Record<string, unknown> | null {
    const map = this.toolCallsByRun.get(runId);
    if (!map) return null;
    const pending = [...map.values()].filter(tc => tc.result === null);
    if (!pending.length) return null;
    return JSON.parse(pending[pending.length - 1].data) as Record<string, unknown>;
  }

  getToolCall(callId: string, runId?: string | null): ToolCallRecord | null {
    const targetRun = runId ?? this.toolCallToRun.get(callId);
    if (!targetRun) return null;
    const tc = this.toolCallsByRun.get(targetRun)?.get(callId);
    if (!tc || (runId && tc.run_id !== runId)) return null;
    return { ...tc };
  }

  markToolStarted(callId: string): void {
    const runId = this.toolCallToRun.get(callId);
    if (!runId) return;
    const tc = this.toolCallsByRun.get(runId)?.get(callId);
    if (tc && tc.result === null) {
      tc.status = 'started';
      this.saveRunTools(runId);
    }
  }

  completeToolCall(callId: string, resultJson: string): void {
    const runId = this.toolCallToRun.get(callId);
    if (!runId) return;
    const tc = this.toolCallsByRun.get(runId)?.get(callId);
    if (tc) {
      tc.result = resultJson;
      this.saveRunTools(runId);
    }
  }

  close(): void {
    // All writes are flushed synchronously via atomic rename or appendFileSync.
  }
}
