import asyncio
import contextlib
import json
import os
from pathlib import Path
import secrets
import shutil
import time
import uuid
from contextlib import asynccontextmanager
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from .attachments import MAX_ATTACHED_IMAGES, MAX_ATTACHMENT_BODY_BYTES, MAX_IMAGE_BYTES
from .config import BrowserSettings, Settings
from .database import Database, normalize_workspace
from .openai_gateway import (
    build_models_response,
    format_completion_response,
    format_openai_error,
    format_stream_chunk,
    parse_chat_completion_request,
)
from .providers import BrowserProvider, DeliveryUnknown
from .runs import RunManager, TERMINAL


def _read_package_version() -> str:
    pkg_path = Path(__file__).resolve().parent.parent / "extension" / "package.json"
    try:
        data = json.loads(pkg_path.read_text("utf-8"))
        return str(data.get("version") or "0.5.0")
    except Exception:
        return "0.5.0"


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


class AttachedImage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-f0-9]{16,64}$")
    name: str = Field(min_length=1, max_length=120)
    mime: Literal["image/png", "image/jpeg", "image/webp", "image/gif"]
    size: int | None = Field(default=None, ge=1, le=MAX_IMAGE_BYTES)


DEFAULT_MAX_STEPS_BY_MODE: dict[str, int] = {"chat": 10, "edit": 20, "agent": 30}
MAX_STEPS_CAP = 50


class StartMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["start"]
    prompt: str = Field(min_length=1, max_length=12000)
    workspace: str = Field(min_length=1, max_length=2000)
    provider: Literal["demo", "browser"] = "demo"
    mode: Literal["chat", "edit", "agent"] = "agent"
    workflow: Literal["plan", "execute"] | None = None
    environment: str | None = Field(default=None, max_length=120)
    session_id: str | None = Field(default=None, max_length=100)
    active_file: str | None = Field(default=None, max_length=2000)
    selection: SelectionContext | None = None
    diagnostics: list[DiagnosticItem] | None = Field(default=None, max_length=30)
    attached_files: list[AttachedFile] | None = Field(default=None, max_length=5)
    attached_images: list[AttachedImage] | None = Field(default=None, max_length=MAX_ATTACHED_IMAGES)
    workspace_files: list[Annotated[str, Field(max_length=500)]] | None = Field(default=None, max_length=80)
    project_instructions: str | None = Field(default=None, max_length=4500)
    max_steps: int | None = Field(default=None, ge=1, le=MAX_STEPS_CAP)
    protocol_version: Literal[2]
    client_id: str = Field(min_length=16, max_length=100)
    submission_id: str = Field(min_length=16, max_length=100)
    demo_language: Literal['javascript', 'python', 'typescript'] = 'javascript'

    @model_validator(mode="after")
    def _resolve_max_steps(self) -> "StartMessage":
        if self.max_steps is None:
            self.max_steps = DEFAULT_MAX_STEPS_BY_MODE[self.mode]
        return self


def create_app(settings: Settings | None = None, provider_override=None):
    settings = settings or Settings()
    db = Database(settings.data_dir / "history.sqlite3")
    browser = BrowserProvider(settings)
    manager = RunManager(db, browser, provider_override)

    @asynccontextmanager
    async def lifespan(app):
        browser.attachments.sweep_expired()
        yield
        await manager.close()
        await browser.close()
        db.close()

    app = FastAPI(title="Muse Agent Trial", lifespan=lifespan)
    app.state.settings = settings
    app.state.db = db
    app.state.browser = browser
    app.state.manager = manager
    version = _read_package_version()
    active_sockets: set[WebSocket] = set()
    shutting_down = False
    allow_testserver = bool(os.environ.get("PYTEST_CURRENT_TEST"))

    def valid_auth(headers):
        return secrets.compare_digest(headers.get("authorization", ""), "Bearer " + settings.token)

    def valid_host(headers):
        raw = headers.get("host", "").strip().lower()
        if not raw:
            return False
        if raw.startswith("["):
            end = raw.find("]")
            if end == -1:
                return False
            host = raw[: end + 1]
            rest = raw[end + 1 :]
        elif ":" in raw:
            host, rest = raw.split(":", 1)
            rest = ":" + rest
        else:
            host, rest = raw, ""
        if rest:
            if not rest.startswith(":") or not rest[1:].isdigit():
                return False
        allowed = {"localhost", "127.0.0.1", "[::1]"}
        if allow_testserver:
            allowed.add("testserver")
        return host in allowed

    def auth(request: Request):
        if not valid_host(request.headers) or not valid_auth(request.headers):
            raise HTTPException(status_code=401, detail="Token local không hợp lệ")

    @app.get("/health")
    async def health():
        return {"ok": True, "app": "muse-agent-trial", "version": version, "protocol_version": 2, "schema_version": 4}

    @app.get("/api/status", dependencies=[Depends(auth)])
    async def status():
        return {"ok": True, "protocol_version": 2, "demo_languages": ['python', 'typescript', 'javascript'], "browser": settings.browser.model_dump(), "browser_open": browser.context is not None, "browser_busy": browser.busy, "quota": browser.last_quota, "session_info": browser.session_info}

    @app.put("/api/browser/config", dependencies=[Depends(auth)])
    async def config(body: BrowserSettings):
        if browser.busy:
            raise HTTPException(409, "Dừng tác vụ Browser trước khi đổi cấu hình")
        await browser.close()
        settings.save_browser(body)
        return {"ok": True}

    @app.post("/api/browser/open", dependencies=[Depends(auth)])
    async def open_browser():
        if browser.busy:
            if browser.page and not browser.page.is_closed():
                try:
                    return await browser.focus()
                except ValueError as exc:
                    raise HTTPException(400, str(exc)) from exc
                except Exception as exc:
                    raise HTTPException(502, f"Không đưa được cửa sổ Muse lên trên: {exc}") from exc
            raise HTTPException(409, "Browser đang chạy tác vụ")
        try:
            return await browser.open()
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(502, f"Không mở được trình duyệt Muse: {exc}") from exc

    @app.post("/api/browser/probe", dependencies=[Depends(auth)])
    async def probe():
        if browser.busy:
            raise HTTPException(409, "Không kiểm tra selector trong lúc agent đang chạy")
        try:
            return await browser.probe()
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(502, f"Lỗi kiểm tra selector Muse: {exc}") from exc

    @app.post("/api/browser/quota", dependencies=[Depends(auth)])
    async def quota():
        if browser.busy:
            raise HTTPException(409, "Không kiểm tra hạn mức trong lúc agent đang chạy")
        try:
            return await browser.read_quota()
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(502, f"Lỗi đọc hạn mức Muse: {exc}") from exc

    @app.post("/api/browser/wake", dependencies=[Depends(auth)])
    async def wake():
        if browser.busy:
            raise HTTPException(409, "Browser đang chạy tác vụ")
        try:
            return await browser.wake_session()
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(502, f"Lỗi kiểm tra phiên Muse: {exc}") from exc

    @app.post("/api/attachments", dependencies=[Depends(auth)])
    async def stage_attachments(request: Request):
        raw = await request.body()
        if len(raw) > MAX_ATTACHMENT_BODY_BYTES:
            raise HTTPException(413, "Yêu cầu đính kèm ảnh quá lớn")
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception as exc:
            raise HTTPException(400, "JSON không hợp lệ") from exc
        if not isinstance(body, dict):
            raise HTTPException(400, "Yêu cầu đính kèm ảnh không hợp lệ")
        try:
            attachments = browser.attachments.stage_batch(body.get("images"))
            return {"ok": True, "attachments": attachments}
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get("/api/sessions", dependencies=[Depends(auth)])
    async def sessions(workspace: str):
        return db.sessions(workspace)

    @app.get("/api/sessions/{session_id}", dependencies=[Depends(auth)])
    async def history(session_id: str, workspace: str):
        session = db.get_session(session_id)
        if not session or normalize_workspace(session["workspace"]) != normalize_workspace(workspace):
            raise HTTPException(404, "Không tìm thấy phiên trong workspace này")
        return {"session": session, "events": db.history(session_id)}

    @app.get("/v1/models", dependencies=[Depends(auth)])
    async def openai_models():
        return build_models_response()

    @app.post("/v1/chat/completions", dependencies=[Depends(auth)])
    async def openai_chat_completions(request: Request):
        raw = await request.body()
        if len(raw) > MAX_ATTACHMENT_BODY_BYTES:
            return JSONResponse(status_code=413, content=format_openai_error("Yêu cầu quá lớn", "invalid_request_error"))
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            return JSONResponse(status_code=400, content=format_openai_error("JSON không hợp lệ", "invalid_request_error"))
        try:
            parsed = parse_chat_completion_request(body)
        except ValueError as exc:
            return JSONResponse(status_code=400, content=format_openai_error(str(exc), "invalid_request_error"))

        chat_provider = provider_override if (provider_override is not None and hasattr(provider_override, "chat_complete")) else browser
        if chat_provider is browser and browser.busy:
            return JSONResponse(
                status_code=409,
                content=format_openai_error("Browser đang chạy tác vụ khác; vui lòng thử lại sau.", "server_error", "browser_busy"),
            )

        req_dir, attachment_paths = browser.attachments.stage_temp_dir(parsed.decoded_images)
        completion_id = "chatcmpl-" + uuid.uuid4().hex[:24]
        created = int(time.time())

        if not parsed.stream:
            try:
                result = await chat_provider.chat_complete(parsed.prompt, attachment_paths=attachment_paths)
                return format_completion_response(
                    completion_id=completion_id,
                    created=created,
                    model=parsed.model,
                    content=result["text"],
                    usage={
                        "prompt_tokens": result["prompt_tokens"],
                        "completion_tokens": result["completion_tokens"],
                        "total_tokens": result["total_tokens"],
                    },
                )
            except DeliveryUnknown as exc:
                return JSONResponse(status_code=502, content=format_openai_error(str(exc), "server_error"))
            except ValueError as exc:
                return JSONResponse(status_code=400, content=format_openai_error(str(exc), "invalid_request_error"))
            except Exception as exc:
                return JSONResponse(status_code=502, content=format_openai_error(str(exc), "server_error"))
            finally:
                if req_dir:
                    shutil.rmtree(req_dir, ignore_errors=True)

        queue: asyncio.Queue[tuple[str, object]] = asyncio.Queue()

        async def run_stream():
            try:
                def on_delta(chunk: str):
                    if chunk:
                        queue.put_nowait(("delta", chunk))

                result = await chat_provider.chat_complete(
                    parsed.prompt,
                    attachment_paths=attachment_paths,
                    on_delta=on_delta,
                )
                queue.put_nowait(("done", result))
            except Exception as exc:
                queue.put_nowait(("error", str(exc)))

        task = asyncio.create_task(run_stream())

        async def event_stream():
            try:
                yield format_stream_chunk(
                    completion_id=completion_id,
                    created=created,
                    model=parsed.model,
                    delta={"role": "assistant", "content": ""},
                    finish_reason=None,
                )
                while True:
                    kind, payload = await queue.get()
                    if kind == "delta":
                        yield format_stream_chunk(
                            completion_id=completion_id,
                            created=created,
                            model=parsed.model,
                            delta={"content": payload},
                            finish_reason=None,
                        )
                    elif kind == "done":
                        result = payload
                        yield format_stream_chunk(
                            completion_id=completion_id,
                            created=created,
                            model=parsed.model,
                            delta={},
                            finish_reason="stop",
                        )
                        if parsed.include_usage:
                            yield format_stream_chunk(
                                completion_id=completion_id,
                                created=created,
                                model=parsed.model,
                                usage={
                                    "prompt_tokens": result["prompt_tokens"],
                                    "completion_tokens": result["completion_tokens"],
                                    "total_tokens": result["total_tokens"],
                                },
                            )
                        yield "data: [DONE]\n\n"
                        break
                    elif kind == "error":
                        yield f"data: {json.dumps(format_openai_error(str(payload), 'server_error'), ensure_ascii=False)}\n\n"
                        yield "data: [DONE]\n\n"
                        break
            finally:
                if not task.done():
                    task.cancel()
                with contextlib.suppress(BaseException):
                    await task
                if req_dir:
                    shutil.rmtree(req_dir, ignore_errors=True)

        return StreamingResponse(
            event_stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/admin/shutdown", dependencies=[Depends(auth)])
    async def shutdown():
        nonlocal shutting_down
        active = db.active_run_count()
        if active or browser.busy:
            raise HTTPException(409, "Dừng các tác vụ trước khi tắt backend")
        callback = getattr(app.state, 'shutdown', None)
        if not callback:
            raise HTTPException(503, 'Server không có bộ điều khiển shutdown')
        shutting_down = True
        try:
            for ws in list(active_sockets):
                with contextlib.suppress(Exception):
                    await ws.close(code=1001)
        finally:
            asyncio.get_running_loop().call_later(.3, callback)
        return {'ok': True}

    @app.websocket("/ws/agent")
    async def agent(websocket: WebSocket):
        if shutting_down or not valid_auth(websocket.headers) or not valid_host(websocket.headers) or websocket.headers.get("origin"):
            await websocket.close(code=1008)
            return
        await websocket.accept()
        active_sockets.add(websocket)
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
            if not isinstance(first, dict):
                raise ValueError('Yêu cầu phải là JSON object')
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
                if not isinstance(run_id, str) or not run_id or not isinstance(client_id, str) or not client_id or not isinstance(workspace, str) or not workspace:
                    raise ValueError('Thiếu run_id/client_id/workspace hợp lệ')
                if type(after) is not int or after < 0:
                    raise ValueError('last_seq không hợp lệ')
            else:
                raise ValueError('Cần start hoặc resume')
            row = manager.attach(run_id, client_id, workspace, owner, after=after)
            await send({'type': 'attached', 'protocol_version': 2, 'run_id': run_id, 'session_id': row['session_id'], 'state': row['status']})
            pending = manager.tool(run_id)
            already_replayed = pending and any(ev.get('type') == 'tool_call' and ev.get('id') == pending.get('id') for ev in db.replay(run_id, after))
            if after > 0 and pending and not already_replayed and row['status'] not in TERMINAL:
                await send(pending)
            if row['status'] in TERMINAL and after >= row['seq']:
                await send({'type': 'done', 'run_id': run_id, 'state': row['status']})
            else:
                sender = asyncio.create_task(events(after))
            while True:
                raw = await asyncio.wait_for(websocket.receive_text(), 35)
                if len(raw.encode()) > 1048576:
                    raise ValueError('Kết quả công cụ quá lớn')
                message = json.loads(raw)
                if not isinstance(message, dict):
                    raise ValueError('Thông điệp phải là JSON object')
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
        except (ValueError, ValidationError, json.JSONDecodeError, asyncio.TimeoutError) as exc:
            with contextlib.suppress(RuntimeError, WebSocketDisconnect):
                await send({
                    'type': 'error',
                    'fatal': True,
                    **({'code': exc.code} if getattr(exc, 'code', None) else {}),
                    'message': str(exc)[:2000],
                })
                await websocket.close(code=1008)
        finally:
            active_sockets.discard(websocket)
            if run_id and run_id in manager.live:
                manager.detach(run_id, owner)
            if sender:
                sender.cancel()
                with contextlib.suppress(asyncio.CancelledError, RuntimeError, WebSocketDisconnect):
                    await sender
            with contextlib.suppress(RuntimeError, WebSocketDisconnect):
                await websocket.close()

    return app
