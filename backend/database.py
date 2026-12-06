import json
import os
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path


def normalize_workspace(workspace: str) -> str:
    return os.path.normcase(os.path.realpath(workspace))


class Database:
    def __init__(self, path: Path):
        self._lock = threading.Lock()
        self.conn = sqlite3.connect(path, check_same_thread=False, timeout=10.0)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript("""
          PRAGMA journal_mode=WAL;
          PRAGMA synchronous=NORMAL;
          CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL,
            provider TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
            role TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS events_session ON events(session_id, id);
          CREATE TABLE IF NOT EXISTS runs (
            id TEXT PRIMARY KEY, client_id TEXT NOT NULL, submission_id TEXT NOT NULL,
            session_id TEXT NOT NULL, workspace TEXT NOT NULL, start_data TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued', seq INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL, UNIQUE(client_id,submission_id));
          CREATE TABLE IF NOT EXISTS run_events (
            run_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
            PRIMARY KEY(run_id,seq));
          CREATE TABLE IF NOT EXISTS tool_calls (
            id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'prepared', result TEXT);
        """)
        columns = {row['name'] for row in self.conn.execute('PRAGMA table_info(sessions)')}
        for name, declaration in [('browser_url', 'TEXT'), ('context_cursor', 'INTEGER NOT NULL DEFAULT 0'), ('prompt_mode', 'TEXT'), ('workflow_state', 'TEXT')]:
            if name not in columns:
                self.conn.execute(f'ALTER TABLE sessions ADD COLUMN {name} {declaration}')
        self.conn.commit()

    def session(self, workspace: str, title: str, provider: str, session_id: str | None = None) -> str:
        now = datetime.now(timezone.utc).isoformat()
        norm_ws = normalize_workspace(workspace)
        with self._lock:
            if session_id:
                row = self.conn.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
                if not row or normalize_workspace(row["workspace"]) != norm_ws or row["provider"] != provider:
                    raise ValueError("Phiên không thuộc workspace hoặc provider hiện tại")
                self.conn.execute("UPDATE sessions SET updated_at=? WHERE id=?", (now, session_id))
            else:
                session_id = str(uuid.uuid4())
                self.conn.execute("INSERT INTO sessions (id,workspace,title,provider,created_at,updated_at) VALUES (?,?,?,?,?,?)", (session_id, norm_ws, title[:100], provider, now, now))
            self.conn.commit()
        return session_id

    def add(self, session_id: str, role: str, data: dict | str):
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            self.conn.execute("INSERT INTO events (session_id,role,data,created_at) VALUES (?,?,?,?)", (session_id, role, json.dumps(data, ensure_ascii=False), now))
            self.conn.execute("UPDATE sessions SET updated_at=? WHERE id=?", (now, session_id))
            self.conn.commit()

    def history(self, session_id: str, limit: int = 150) -> list[dict]:
        with self._lock:
            rows = self.conn.execute("SELECT id,role,data,created_at FROM events WHERE session_id=? ORDER BY id DESC LIMIT ?", (session_id, limit)).fetchall()
        return [{"id": row['id'], "role": row["role"], "data": json.loads(row["data"]), "created_at": row["created_at"]} for row in reversed(rows)]

    def sessions(self, workspace: str) -> list[dict]:
        norm_ws = normalize_workspace(workspace)
        with self._lock:
            rows = self.conn.execute("SELECT * FROM sessions ORDER BY updated_at DESC").fetchall()
        return [dict(row) for row in rows if normalize_workspace(row["workspace"]) == norm_ws][:50]

    def get_session(self, session_id: str):
        with self._lock:
            row = self.conn.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
        if not row:
            return None
        out = dict(row)
        raw_wf = out.get("workflow_state")
        if isinstance(raw_wf, str) and raw_wf.strip():
            try:
                out["workflow_state"] = json.loads(raw_wf)
            except Exception:
                out["workflow_state"] = None
        else:
            out["workflow_state"] = None
        return out

    def set_workflow_state(self, session_id: str, state: dict | None) -> None:
        now = datetime.now(timezone.utc).isoformat()
        encoded = json.dumps(state, ensure_ascii=False) if state is not None else None
        with self._lock:
            self.conn.execute(
                "UPDATE sessions SET workflow_state=?, updated_at=? WHERE id=?",
                (encoded, now, session_id),
            )
            self.conn.commit()

    def close(self):
        with self._lock:
            self.conn.close()

    def emit(self, run_id, event):
        with self._lock:
            with self.conn:
                self.conn.execute('UPDATE runs SET seq=seq+1 WHERE id=?', (run_id,))
                seq = self.conn.execute('SELECT seq FROM runs WHERE id=?', (run_id,)).fetchone()[0]
                event = {**event, 'run_id': run_id, 'seq': seq}
                self.conn.execute('INSERT INTO run_events VALUES (?,?,?)', (run_id, seq, json.dumps(event, ensure_ascii=False)))
        return event

    def run(self, run_id):
        with self._lock:
            row = self.conn.execute('SELECT * FROM runs WHERE id=?', (run_id,)).fetchone()
        return dict(row) if row else None

    def replay(self, run_id, after=0):
        with self._lock:
            rows = self.conn.execute('SELECT data FROM run_events WHERE run_id=? AND seq>? ORDER BY seq', (run_id, after)).fetchall()
        return [json.loads(row[0]) for row in rows]

    def state(self, run_id, status):
        with self._lock:
            self.conn.execute('UPDATE runs SET status=? WHERE id=?', (status, run_id))
            self.conn.commit()

    def thread(self, session_id, url, cursor, prompt_mode=None):
        with self._lock:
            if prompt_mode is not None:
                self.conn.execute('UPDATE sessions SET browser_url=?,context_cursor=?,prompt_mode=? WHERE id=?', (url, cursor, prompt_mode, session_id))
            else:
                self.conn.execute('UPDATE sessions SET browser_url=?,context_cursor=? WHERE id=?', (url, cursor, session_id))
            self.conn.commit()

    def active_run_count(self) -> int:
        with self._lock:
            return self.conn.execute("SELECT count(*) FROM runs WHERE status NOT IN ('completed','cancelled','failed','needs_reconciliation')").fetchone()[0]

    def unfinished_runs(self) -> list[dict]:
        with self._lock:
            rows = self.conn.execute("SELECT id FROM runs WHERE status NOT IN ('completed','cancelled','failed','needs_reconciliation')").fetchall()
        return [dict(row) for row in rows]

    def find_submission(self, client_id: str, submission_id: str) -> dict | None:
        with self._lock:
            row = self.conn.execute('SELECT * FROM runs WHERE client_id=? AND submission_id=?', (client_id, submission_id)).fetchone()
        return dict(row) if row else None

    def active_workspace_run(self, workspace: str) -> dict | None:
        norm_ws = normalize_workspace(workspace)
        with self._lock:
            rows = self.conn.execute("SELECT id, workspace FROM runs WHERE status NOT IN ('completed','cancelled','failed','needs_reconciliation')").fetchall()
        for row in rows:
            if normalize_workspace(row["workspace"]) == norm_ws:
                return {"id": row["id"]}
        return None

    def create_run(self, run_id: str, client_id: str, submission_id: str, session_id: str, workspace: str, start_data_json: str, created_at: str) -> None:
        norm_ws = normalize_workspace(workspace)
        with self._lock:
            self.conn.execute(
                'INSERT INTO runs(id,client_id,submission_id,session_id,workspace,start_data,created_at) VALUES(?,?,?,?,?,?,?)',
                (run_id, client_id, submission_id, session_id, norm_ws, start_data_json, created_at),
            )
            self.conn.commit()

    def insert_tool_call(self, call_id: str, run_id: str, data_json: str) -> None:
        with self._lock:
            self.conn.execute('INSERT INTO tool_calls(id,run_id,data) VALUES(?,?,?)', (call_id, run_id, data_json))
            self.conn.commit()

    def pending_tool_call(self, run_id: str) -> dict | None:
        with self._lock:
            row = self.conn.execute('SELECT * FROM tool_calls WHERE run_id=? AND result IS NULL ORDER BY rowid DESC LIMIT 1', (run_id,)).fetchone()
        return json.loads(row['data']) if row else None

    def get_tool_call(self, call_id: str, run_id: str | None = None) -> dict | None:
        with self._lock:
            if run_id is not None:
                row = self.conn.execute('SELECT * FROM tool_calls WHERE id=? AND run_id=?', (call_id, run_id)).fetchone()
            else:
                row = self.conn.execute('SELECT * FROM tool_calls WHERE id=?', (call_id,)).fetchone()
        return dict(row) if row else None

    def mark_tool_started(self, call_id: str) -> None:
        with self._lock:
            self.conn.execute("UPDATE tool_calls SET status='started' WHERE id=? AND result IS NULL", (call_id,))
            self.conn.commit()

    def complete_tool_call(self, call_id: str, encoded_result: str) -> None:
        with self._lock:
            self.conn.execute("UPDATE tool_calls SET status='completed', result=? WHERE id=?", (encoded_result, call_id))
            self.conn.commit()
