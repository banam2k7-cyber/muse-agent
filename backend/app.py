import asyncio
import contextlib
import json
import logging
import secrets
import uuid
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .config import BrowserSettings, Settings
from .database import Database
from .providers import BrowserProvider, DemoProvider
from .runs import RunManager, TERMINAL

logger = logging.getLogger("muse-agent")


class SelectionContext(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=2000)
    start_line: int = Field(ge=1, le=1000000)
    end_line: int = Field(ge=1, le=1000000)
    text: str = Field(min_length=1, max_length=12000)


class DiagnosticItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=2000)
    line: int = Field(ge=1, le=1000000)
    severity: Literal["error", "warning"] = "error"
    message: str = Field(min_length=1, max_length=1000)
    source: str | None = Field(default=None, max_length=100)


class AttachedFile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=2000)
    content: str = Field(max_length=24000)


class StartMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["start"]
    prompt: str = Field(min_length=1, max_length=12000)
    workspace: str = Field(min_length=1, max_length=2000)
    provider: Literal["demo", "browser"] = "demo"
    mode: Literal["chat", "edit", "agent"] = "agent"
    environment: str | None = Field(default=None, max_length=120)
    session_id: str | None = None
    active_file: str | None = None
    selection: SelectionContext | None = None
    diagnostics: list[DiagnosticItem] | None = Field(default=None, max_length=30)
    attached_files: list[AttachedFile] | None = Field(default=None, max_length=5)
    workspace_files: list[str] | None = Field(default=None, max_length=80)
    project_instructions: str | None = Field(default=None, max_length=4500)
    max_steps: int = Field(default=20, ge=1, le=40)
    protocol_version: Literal[2]
    client_id: str = Field(min_length=16, max_length=100)
    submission_id: str = Field(min_length=16, max_length=100)
    demo_language: Literal['javascript', 'python', 'typescript'] = 'javascript'


def create_app(settings: Settings | None = None, provider_override=None):
    settings = settings or Settings()
    db = Database(settings.data_dir / "history.sqlite3")
    browser = BrowserProvider(settings)
    manager = RunManager(db, browser, provider_override)

    @asynccontextmanager
    async def lifespan(app):
        yield
        await manager.close()
        await browser.close()
        db.close()

    app = FastAPI(title="Muse Agent Trial", lifespan=lifespan)
    app.state.settings = settings
    app.state.db = db
    app.state.browser = browser
    app.state.manager = manager

    def valid_auth(headers):
        return secrets.compare_digest(headers.get("authorization", ""), "Bearer " + settings.token)

    def valid_host(headers):
        host = headers.get("host", "").split(":")[0].lower()
        return host in {"localhost", "127.0.0.1", "testserver"}

    def auth(request: Request):
        if not valid_host(request.headers) or not valid_auth(request.headers):
            raise HTTPException(status_code=401, detail="Token local không hợp lệ")

    @app.get("/health")
    async def health():
        return {"ok": True, "app": "muse-agent-trial", "version": "0.4.1", "protocol_version": 2, "schema_version": 4}

    @app.get("/api/status", dependencies=[Depends(auth)])
    async def status():
        return {"ok": True, "protocol_version": 2, "demo_languages": ['python', 'typescript', 'javascript'], "browser": settings.browser.model_dump(), "browser_open": browser.context is not None, "browser_busy": browser.busy}

    @app.put("/api/browser/config", dependencies=[Depends(auth)])
    async def config(body: BrowserSettings):
        if browser.busy:
            raise HTTPException(409, "Dừng tác vụ Browser trước khi đổi cấu hình")
        await browser.close()
        settings.save_browser(body)
        return {"ok": True}

    @app.post("/api/browser/open", dependencies=[Depends(auth)])
    async def open_browser():
        try:
            if browser.busy:
                raise ValueError("Browser đang chạy tác vụ")
            return await browser.open()
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.post("/api/browser/probe", dependencies=[Depends(auth)])
    async def probe():
        try:
            return await browser.probe()
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get("/api/sessions", dependencies=[Depends(auth)])
    async def sessions(workspace: str):
        return db.sessions(workspace)

    @app.get("/api/sessions/{session_id}", dependencies=[Depends(auth)])
    async def history(session_id: str, workspace: str):
        session = db.get_session(session_id)
        if not session or session["workspace"] != workspace:
            raise HTTPException(404, "Không tìm thấy phiên trong workspace này")
        return {"session": session, "events": db.history(session_id)}

    @app.post("/api/admin/shutdown", dependencies=[Depends(auth)])
    async def shutdown():
        active = db.active_run_count()
        if active or browser.busy:
            raise HTTPException(409, "Dừng các tác vụ trước khi tắt backend")
        callback = getattr(app.state, 'shutdown', None)
        if not callback:
            raise HTTPException(503, 'Server không có bộ điều khiển shutdown')
        asyncio.get_running_loop().call_later(.3, callback)
        return {'ok': True}

    @app.websocket("/ws/agent")
    async def agent(websocket: WebSocket):
        if not valid_auth(websocket.headers) or not valid_host(websocket.headers) or websocket.headers.get("origin"):
            await websocket.close(code=1008)
            return
        await websocket.accept()
        run_id = None
        owner = str(uuid.uuid4())
        sender = None
        send_lock = asyncio.Lock()

        async def send(event):
            async with send_lock:
                await websocket.send_json(event)

        async def events(after):
            rt = manager.runtime(run_id)
            cursor = after
            while True:
                rt.changed.clear()
                for event in db.replay(run_id, cursor):
                    if event['type'] in ('final', 'tool_call', 'error', 'done'):
                        while rt.ephemeral:
                            await send(rt.ephemeral.popleft())
                    await send(event)
                    cursor = event['seq']
                    if event['type'] == 'done':
                        return
                while rt.ephemeral:
                    await send(rt.ephemeral.popleft())
                try:
                    await asyncio.wait_for(rt.changed.wait(), 10)
                except asyncio.TimeoutError:
                    await send({'type': 'heartbeat', 'run_id': run_id, 'seq': cursor})

        try:
            raw = await asyncio.wait_for(websocket.receive_text(), 30)
            if len(raw.encode("utf-8")) > 262144:
                raise ValueError('Yêu cầu quá lớn')
            first = json.loads(raw)
            if first.get('protocol_version') != 2:
                raise ValueError('Protocol không tương thích. Cập nhật backend và extension lên 0.2.')
            if first.get('type') == 'start':
                start = StartMessage.model_validate(first)
                run_id = manager.start(start)
                client_id, workspace = start.client_id, start.workspace
                after = 0
            elif first.get('type') == 'resume':
                run_id = first.get('run_id')
                client_id, workspace = first.get('client_id'), first.get('workspace')
                after = first.get('last_seq', 0)
                if type(after) is not int or after < 0:
                    raise ValueError('last_seq không hợp lệ')
            else:
                raise ValueError('Cần start hoặc resume')
            row = manager.attach(run_id, client_id, workspace, owner)
            if after > row['seq']:
                raise ValueError('Cursor vượt sự kiện đã lưu')
            await send({'type': 'attached', 'protocol_version': 2, 'run_id': run_id, 'session_id': row['session_id'], 'state': row['status']})
            pending = manager.tool(run_id)
            if after > 0 and pending and row['status'] not in TERMINAL:
                await send(pending)
            sender = asyncio.create_task(events(after))
            if row['status'] in TERMINAL and after >= row['seq']:
                await send({'type': 'done', 'run_id': run_id, 'state': row['status']})
            while True:
                raw = await asyncio.wait_for(websocket.receive_text(), 35)
                if len(raw.encode()) > 1048576:
                    raise ValueError('Kết quả công cụ quá lớn')
                message = json.loads(raw)
                kind = message.get('type')
                if kind in {'ping', 'pong'}:
                    if kind == 'ping':
                        await send({'type': 'pong'})
                elif kind == 'cancel':
                    await manager.cancel(run_id)
                elif kind in {'tool_started', 'tool_phase', 'tool_result'}:
                    await send(manager.accept(run_id, owner, message))
                else:
                    raise ValueError('Thông điệp không hợp lệ')
        except WebSocketDisconnect:
            pass
        except (ValueError, ValidationError, asyncio.TimeoutError) as exc:
            with contextlib.suppress(RuntimeError, WebSocketDisconnect):
                await send({'type': 'error', 'fatal': True, 'message': str(exc)[:2000]})
                await websocket.close(code=1008)
        finally:
            if run_id and run_id in manager.live:
                manager.detach(run_id, owner)
            if sender:
                sender.cancel()
                with contextlib.suppress(asyncio.CancelledError, RuntimeError, WebSocketDisconnect):
                    await sender
            with contextlib.suppress(RuntimeError, WebSocketDisconnect):
                await websocket.close()

    return app
