"""Durable tasks: WebSocket attachments do not own task lifetime."""
import asyncio
from collections import deque
import contextlib
import hashlib
import json
import os
import uuid
from datetime import datetime, timezone

from .providers import DemoProvider
from .workflow import (
    PLAN_MAX_STEPS,
    build_execute_phase_prompt,
    build_plan_finalize_nudge,
    build_plan_phase_prompt,
    complete_plan_phase,
    create_plan_state,
    detect_workflow_trigger,
    evaluate_execute_final,
    record_tool_outcome,
    start_execute_phase,
)

TERMINAL = {'completed', 'cancelled', 'failed', 'needs_reconciliation'}


class ExecutorBusyError(ValueError):
    code = 'executor_busy'

def fingerprint(tool, args):
    raw = json.dumps({'tool': tool, 'args': args}, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    return hashlib.sha256(raw.encode()).hexdigest()

class Runtime:
    def __init__(self):
        self.task = None
        self.owner = None
        self.changed = asyncio.Event()
        self.connected = asyncio.Event()
        self.result = asyncio.Event()
        self.ephemeral = deque(maxlen=64)

class RunManager:
    def __init__(self, db, browser, provider_override=None, grace=90):
        self.db, self.browser, self.override = db, browser, provider_override
        self.grace = grace
        self.live = {}
        self.closing = False
        # Never replay an upstream send or a command after a backend crash.
        for row in db.unfinished_runs():
            db.state(row['id'], 'needs_reconciliation')
            db.emit(row['id'], {'type': 'error', 'message': 'Backend đã khởi động lại. Kiểm tra thay đổi/lệnh trước khi tạo tác vụ mới; không tự chạy lại.', 'state': 'needs_reconciliation'})
            db.emit(row['id'], {'type': 'done', 'state': 'needs_reconciliation'})

    def runtime(self, run_id):
        return self.live.setdefault(run_id, Runtime())

    def emit(self, run_id, event):
        self.db.emit(run_id, event)
        self.runtime(run_id).changed.set()

    def emit_ephemeral(self, run_id, event):
        rt = self.runtime(run_id)
        rt.ephemeral.append({**event, 'run_id': run_id})
        rt.changed.set()

    def state(self, run_id, state, message=None):
        self.db.state(run_id, state)
        self.emit(run_id, {'type': 'state', 'state': state, **({'message': message} if message else {})})

    def start(self, start):
        data = start.model_dump()
        existing = self.db.find_submission(start.client_id, start.submission_id)
        if existing:
            try:
                existing_data = type(start).model_validate(json.loads(existing['start_data'])).model_dump()
            except Exception:
                existing_data = None
            if existing_data != data:
                raise ValueError('submission_id đã được dùng với nội dung khác')
            return existing['id']
        workspace = os.path.normcase(os.path.realpath(start.workspace))
        active = self.db.active_workspace_run(workspace)
        if active:
            raise ValueError('Workspace đang có tác vụ; kết nối lại hoặc dừng tác vụ đó trước')
        session = self.db.session(start.workspace, start.prompt, start.provider, start.session_id)
        run_id = str(uuid.uuid4())
        self.db.create_run(run_id, start.client_id, start.submission_id, session, workspace, json.dumps(data), datetime.now(timezone.utc).isoformat())
        user_event = {'prompt': start.prompt, 'workspace': start.workspace, 'active_file': start.active_file, 'mode': start.mode}
        if start.environment:
            user_event['environment'] = start.environment
        if start.selection:
            user_event['selection'] = start.selection.model_dump()
        if start.diagnostics:
            user_event['diagnostics'] = [item.model_dump() for item in start.diagnostics]
        if start.attached_files:
            user_event['attached_files'] = [item.model_dump() for item in start.attached_files]
        if getattr(start, 'attached_images', None):
            user_event['attached_images'] = [item.model_dump() for item in start.attached_images]
        if start.workspace_files:
            user_event['workspace_files'] = [str(p)[:300] for p in start.workspace_files[:80]]
        if start.project_instructions:
            user_event['project_instructions'] = start.project_instructions[:4500]
        self.db.add(session, 'user', user_event)
        self.emit(run_id, {'type': 'session', 'session_id': session, 'provider': start.provider})
        self.runtime(run_id).task = asyncio.create_task(self.run(run_id, start))
        return run_id

    def attach(self, run_id, client_id, workspace, owner, after=0):
        row = self.db.run(run_id)
        if not row or row['client_id'] != client_id or row['workspace'] != os.path.normcase(os.path.realpath(workspace)):
            raise ValueError('Tác vụ không thuộc client/workspace này')
        if after > row['seq']:
            raise ValueError('Cursor vượt sự kiện đã lưu')
        rt = self.runtime(run_id)
        if rt.owner and rt.owner != owner:
            raise ExecutorBusyError('Tác vụ đã có một executor kết nối; đóng kết nối cũ trước')
        rt.owner = owner
        rt.connected.set()
        rt.changed.set()
        return row

    def detach(self, run_id, owner):
        rt = self.live.get(run_id)
        if rt and rt.owner == owner:
            rt.owner = None
            rt.connected.clear()
            if (rt.task and rt.task.done()) or (self.db.run(run_id) or {}).get('status') in TERMINAL:
                self.live.pop(run_id, None)

    async def executor(self, run_id):
        rt = self.runtime(run_id)
        if not rt.connected.is_set():
            self.state(run_id, 'reconnecting', 'Đợi extension kết nối lại; chưa gửi thêm công cụ.')
            try:
                await asyncio.wait_for(rt.connected.wait(), self.grace)
            except asyncio.TimeoutError:
                self.state(run_id, 'paused', f'Mất kết nối quá {int(round(self.grace))} giây. Bấm Tiếp tục để nối lại tác vụ.')
                max_pause = float(os.environ.get('MUSE_MAX_PAUSE_SECONDS', '1800'))
                try:
                    await asyncio.wait_for(rt.connected.wait(), max_pause)
                except asyncio.TimeoutError as exc:
                    raise TimeoutError('Tác vụ đã tạm dừng quá lâu do mất kết nối với extension.') from exc

    def tool(self, run_id):
        return self.db.pending_tool_call(run_id)

    def accept(self, run_id, owner, message):
        rt = self.runtime(run_id)
        if rt.owner != owner:
            raise ValueError('Executor lease không còn hợp lệ')
        run_row = self.db.run(run_id)
        if not run_row or run_row['status'] in TERMINAL:
            raise ValueError('Tác vụ đã kết thúc')
        row = self.db.get_tool_call(message.get('id'), run_id)
        if not row or json.loads(row['data'])['fingerprint'] != message.get('fingerprint'):
            raise ValueError('Tool ID/fingerprint không khớp')
        kind = message['type']
        if kind == 'tool_started':
            self.db.mark_tool_started(row['id'])
            if not row['result']:
                self.state(run_id, 'awaiting_approval')
        elif kind == 'tool_phase':
            if message.get('phase') not in {'awaiting_approval', 'executing_tool'}:
                raise ValueError('Trạng thái công cụ không hợp lệ')
            if not row['result']:
                self.state(run_id, message['phase'])
        elif kind == 'tool_result':
            result = message.get('result')
            if not isinstance(result, dict) or type(result.get('ok')) is not bool:
                raise ValueError('Kết quả công cụ cần ok kiểu boolean')
            encoded = json.dumps(result, sort_keys=True, ensure_ascii=False)
            if row['result'] and row['result'] != encoded:
                raise ValueError('Tool ID đã có kết quả khác; không ghi đè')
            was_complete = bool(row['result'])
            self.db.complete_tool_call(row['id'], encoded)
            if not was_complete:
                rt.result.set()
        return {'type': 'ack', 'for': kind, 'id': row['id'], 'fingerprint': message['fingerprint'],
                'previously_started': row['status'] == 'started'}

    async def cancel(self, run_id):
        rt = self.runtime(run_id)
        if rt.task and not rt.task.done():
            rt.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await rt.task
        else:
            row = self.db.run(run_id)
            if row and row['status'] not in TERMINAL:
                final_state = 'needs_reconciliation' if self.closing else 'cancelled'
                self.state(run_id, final_state)
                self.emit(run_id, {'type': 'done', 'state': final_state})

    async def run(self, run_id, start):
        session_id = self.db.run(run_id)['session_id']
        provider = self.override or (DemoProvider(start.demo_language) if start.provider == 'demo' else self.browser)
        browser_started = False
        cancelled = False
        try:
            await self.executor(run_id)
            if provider is self.browser:
                await provider.begin_run(self.db.get_session(session_id))
                browser_started = True
            seen_read_only = {}
            read_only_tools = {'list_files', 'read_file', 'search'}
            wf_kind, clean_prompt = detect_workflow_trigger(start.prompt, getattr(start, 'workflow', None))
            effective_mode = 'chat' if wf_kind == 'plan' else ('agent' if (wf_kind == 'execute' and start.mode == 'chat') else start.mode)
            effective_max_steps = min(start.max_steps, PLAN_MAX_STEPS) if wf_kind == 'plan' else start.max_steps
            wf_state = None
            if wf_kind == 'plan':
                existing_wf = (self.db.get_session(session_id) or {}).get('workflow_state')
                is_revision = bool(existing_wf and existing_wf.get('plan') and existing_wf.get('phase') in {'plan', 'awaiting_approval'})
                wf_state = create_plan_state(clean_prompt, existing_wf)
                self.db.set_workflow_state(session_id, wf_state)
                self.emit(run_id, {'type': 'workflow_state', 'workflow': wf_state})
                self.db.add(session_id, 'system', {'message': build_plan_phase_prompt(clean_prompt, is_revision)})
            elif wf_kind == 'execute':
                existing_wf = (self.db.get_session(session_id) or {}).get('workflow_state')
                wf_state = start_execute_phase(existing_wf, clean_prompt)
                self.db.set_workflow_state(session_id, wf_state)
                self.emit(run_id, {'type': 'workflow_state', 'workflow': wf_state})
                self.db.add(session_id, 'system', {'message': build_execute_phase_prompt(wf_state)})

            for step in range(effective_max_steps):
                await self.executor(run_id)
                request_id = uuid.uuid4().hex[:12]
                self.state(run_id, 'generating', f'Bước {step+1}: đang chờ {start.provider}.')
                progress = lambda event: self.emit_ephemeral(run_id, event) if event.get('type') == 'progress' else self.emit(run_id, event)
                if provider is self.browser:
                    extra_kwargs = {'attached_images': start.attached_images} if (step == 0 and getattr(start, 'attached_images', None)) else {}
                    action = await provider.generate(
                        self.db.history(session_id),
                        step,
                        request_id=request_id,
                        progress=progress,
                        mode=effective_mode,
                        **extra_kwargs,
                    )
                    if provider.page:
                        self.db.thread(session_id, provider.page.url, provider.cursor, getattr(provider, 'prompt_mode', None))
                else:
                    action = await provider.generate(self.db.history(session_id), step)
                    action.request_id = request_id
                action.check()
                self.db.add(session_id, 'assistant', action.model_dump(exclude_none=True))
                if action.type == 'final':
                    if wf_kind == 'plan' and wf_state is not None:
                        wf_state = complete_plan_phase(wf_state, action.message)
                        self.db.set_workflow_state(session_id, wf_state)
                        self.db.add(session_id, 'system', {'kind': 'workflow_plan', 'workflow': wf_state})
                        self.emit(run_id, {'type': 'workflow_plan', 'workflow': wf_state})
                        self.emit(run_id, {'type': 'workflow_state', 'workflow': wf_state})
                        self.state(run_id, 'completed')
                        return
                    if wf_kind == 'execute' and wf_state is not None:
                        decision, verify_prompt = evaluate_execute_final(wf_state)
                        if decision == 'verify' and step + 1 < effective_max_steps and verify_prompt:
                            self.db.set_workflow_state(session_id, wf_state)
                            self.emit(run_id, {'type': 'workflow_state', 'workflow': wf_state})
                            self.state(run_id, 'verifying', 'Đang kiểm chứng thay đổi (Verify)…')
                            self.db.add(session_id, 'system', {'message': verify_prompt})
                            continue
                        if wf_state.get('phase') != 'completed':
                            wf_state['phase'] = 'completed'
                            for wf_step in (wf_state.get('plan') or {}).get('steps') or []:
                                wf_step['status'] = 'done'
                        self.db.set_workflow_state(session_id, wf_state)
                        self.emit(run_id, {'type': 'workflow_state', 'workflow': wf_state})
                    self.emit(run_id, {'type': 'final', 'message': action.message})
                    self.state(run_id, 'completed')
                    return
                allowed_tools = {
                    'chat': {'list_files', 'read_file', 'search'},
                    'edit': {'list_files', 'read_file', 'search', 'write_file', 'edit_file'},
                    'agent': {'list_files', 'read_file', 'search', 'write_file', 'edit_file', 'run_command'},
                }[effective_mode]
                specs = [(c.tool, c.args, c.message) for c in action.calls] if action.type == 'tools' else [(action.tool, action.args, action.message)]
                repeated_read_only = False
                for tool_name, tool_args, tool_msg in specs:
                    if tool_name not in allowed_tools:
                        mode_label = 'Plan (chỉ-đọc)' if wf_kind == 'plan' else effective_mode
                        blocked = {'ok': False, 'error': f'Công cụ {tool_name} không được phép trong chế độ {mode_label}. Hãy trả lời bằng final hoặc chỉ dùng công cụ được phép.'}
                        self.db.add(session_id, 'tool', {'tool': tool_name, **blocked})
                        self.emit(run_id, {'type': 'tool_result', 'tool': tool_name, 'result': blocked})
                        continue
                    await self.executor(run_id)
                    call = {'type': 'tool_call', 'id': str(uuid.uuid4()), 'tool': tool_name, 'args': tool_args,
                            'message': tool_msg, 'fingerprint': fingerprint(tool_name, tool_args)}
                    self.db.insert_tool_call(call['id'], run_id, json.dumps(call, ensure_ascii=False))
                    self.runtime(run_id).result.clear()
                    self.state(run_id, 'awaiting_approval')
                    self.emit(run_id, call)
                    deadline = asyncio.get_running_loop().time() + 600
                    while True:
                        self.runtime(run_id).result.clear()
                        row = self.db.get_tool_call(call['id'])
                        if row and row['result']:
                            result = json.loads(row['result'])
                            break
                        if not self.runtime(run_id).connected.is_set():
                            await self.executor(run_id)
                            deadline = asyncio.get_running_loop().time() + 600
                        try:
                            await asyncio.wait_for(self.runtime(run_id).result.wait(), min(1, max(.01, deadline-asyncio.get_running_loop().time())))
                        except asyncio.TimeoutError:
                            if asyncio.get_running_loop().time() >= deadline:
                                raise TimeoutError('Hết 10 phút chờ duyệt/kết quả công cụ; kiểm tra thao tác trước khi thử lại')
                    self.db.add(session_id, 'tool', {'tool': tool_name, **result})
                    self.emit(run_id, {'type': 'tool_result', 'tool': tool_name, 'result': result, 'id': call['id']})
                    if wf_state is not None and wf_kind == 'execute' and record_tool_outcome(wf_state, tool_name, tool_args, result):
                        self.db.set_workflow_state(session_id, wf_state)
                        self.emit(run_id, {'type': 'workflow_state', 'workflow': wf_state})
                    if result.get('unknown'):
                        self.state(run_id, 'needs_reconciliation', 'Không rõ công cụ đã chạy đến đâu. Kiểm tra file/lệnh; không tự chạy lại.')
                        return
                    if result.get('denied'):
                        self.emit(run_id, {'type': 'final', 'message': 'Đã dừng vì bạn từ chối thao tác.'})
                        self.state(run_id, 'completed')
                        return
                    if tool_name in read_only_tools:
                        if result.get('ok'):
                            count = seen_read_only.get(call['fingerprint'], 0) + 1
                            seen_read_only[call['fingerprint']] = count
                            if count >= 2:
                                repeated_read_only = True
                    elif result.get('ok'):
                        seen_read_only.clear()
                if wf_kind == 'plan' and step == effective_max_steps - 2:
                    self.db.add(session_id, 'system', {'message': build_plan_finalize_nudge()})
                elif repeated_read_only:
                    self.db.add(session_id, 'system', {
                        'message': 'You already ran the same read-only inspection without any file changes since then. Stop re-checking and finish now by returning {"protocol_version":2,"request_id":"<current request_id>","type":"final","message":"Tóm tắt kết quả bằng tiếng Việt"}.',
                    })
            pause_msg = f'Đã tạm dừng sau {effective_max_steps} bước. Kiểm tra thay đổi rồi bấm Tiếp tục nếu muốn chạy tiếp.'
            self.db.add(session_id, 'system', {
                'kind': 'step_limit',
                'steps': effective_max_steps,
                'mode': effective_mode,
                'message': pause_msg,
            })
            self.emit(run_id, {
                'type': 'step_limit',
                'steps': effective_max_steps,
                'mode': effective_mode,
                'message': pause_msg,
            })
            self.state(run_id, 'completed', f'Đã tạm dừng sau {effective_max_steps} bước.')
            return
        except asyncio.CancelledError:
            cancelled = True
            self.db.add(session_id, 'system', {'message': 'Backend dừng khi tác vụ chưa kết thúc; cần kiểm tra kết quả.' if self.closing else 'Bạn đã dừng tác vụ. Kiểm tra kết quả công cụ đang chạy nếu có.'})
            self.state(run_id, 'needs_reconciliation' if self.closing else 'cancelled')
            raise
        except Exception as exc:
            state = getattr(exc, 'state', 'failed')
            self.db.add(session_id, 'system', {'message': str(exc)[:2000]})
            self.state(run_id, state)
            self.emit(run_id, {'type': 'error', 'message': str(exc)[:2000], 'state': state,
                               **({'detail': exc.raw_reply} if getattr(exc, 'raw_reply', None) else {})})
        finally:
            if getattr(start, 'attached_images', None):
                with contextlib.suppress(Exception):
                    self.browser.attachments.remove_ids(start.attached_images)
            if browser_started:
                with contextlib.suppress(Exception):
                    await self.browser.end_run(cancelled=cancelled)
            self.emit(run_id, {'type': 'done', 'state': self.db.run(run_id)['status']})
            rt = self.live.get(run_id)
            if rt and rt.owner is None:
                self.live.pop(run_id, None)

    async def close(self):
        self.closing = True
        runtimes = list(self.live.values())
        for rt in runtimes:
            if rt.task and not rt.task.done():
                rt.task.cancel()
        await asyncio.gather(*(rt.task for rt in runtimes if rt.task), return_exceptions=True)
