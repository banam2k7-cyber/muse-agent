import json
import uuid

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.app import MAX_STEPS_CAP, StartMessage, create_app
from backend.config import Settings
from backend.protocol import (
    Action,
    build_mode_upgrade_prompt,
    build_system_prompt,
    extract_thought,
    format_repair_hint,
    parse_action,
)
from backend.providers import context_payload


@pytest.fixture
def client(tmp_path):
    settings = Settings(tmp_path)
    with TestClient(create_app(settings)) as instance:
        instance.headers["Authorization"] = "Bearer " + settings.token
        yield instance, settings


def test_auth_and_config(client):
    http, settings = client
    assert http.get("/health").json()["app"] == "muse-agent-trial"
    assert http.get("/api/status", headers={"Authorization": "invalid"}).status_code == 401
    assert http.get("/api/status", headers={"Host": "evil.example"}).status_code == 401
    assert http.put("/api/browser/config", json={"url": "file:///secret"}).status_code == 422
    assert http.put("/api/browser/config", json={"url": "https://muse.ai/", "response_selector": ".assistant"}).status_code == 200
    assert Settings(settings.data_dir).browser.response_selector == ".assistant"


def test_websocket_auth_and_browser_origin(client):
    http, settings = client
    with pytest.raises(WebSocketDisconnect):
        with http.websocket_connect("/ws/agent", headers={"Authorization": "invalid"}):
            pass
    with pytest.raises(WebSocketDisconnect):
        with http.websocket_connect("/ws/agent", headers={"Origin": "http://evil.example"}):
            pass


def test_agent_demo_history_and_isolation(client):
    http, settings = client
    tools = []
    with http.websocket_connect("/ws/agent") as ws:
        ws.send_json({"protocol_version": 2, "client_id": str(uuid.uuid4()), "submission_id": str(uuid.uuid4()), "type": "start", "prompt": "demo", "workspace": "D:/demo", "provider": "demo"})
        while True:
            event = ws.receive_json()
            if event["type"] == "session":
                session_id = event["session_id"]
            if event["type"] == "tool_call":
                tools.append(event["tool"])
                ws.send_json({"type": "tool_result", "id": event["id"], "fingerprint": event["fingerprint"], "result": {"ok": True, "output": "test"}})
            if event["type"] == "final":
                assert "kịch bản" in event["message"]
            if event["type"] == "done":
                break
    assert tools == ["list_files", "write_file", "run_command"]
    history = http.get(f"/api/sessions/{session_id}", params={"workspace": "D:/demo"}).json()
    assert len([row for row in history["events"] if row["role"] == "tool"]) == 3
    assert http.get(f"/api/sessions/{session_id}", params={"workspace": "D:/other"}).status_code == 404


def test_denied_tool_stops_without_retry(client):
    http, _ = client
    with http.websocket_connect("/ws/agent") as ws:
        ws.send_json({"protocol_version": 2, "client_id": str(uuid.uuid4()), "submission_id": str(uuid.uuid4()), "type": "start", "prompt": "demo", "workspace": "test", "provider": "demo"})
        while True:
            event = ws.receive_json()
            if event["type"] == "tool_call":
                ws.send_json({"type": "tool_result", "id": event["id"], "fingerprint": event["fingerprint"], "result": {"ok": False, "denied": True}})
            if event["type"] == "final":
                assert "từ chối" in event["message"]
            if event["type"] == "done":
                break


def test_cancel_records_interruption(client):
    http, _ = client
    with http.websocket_connect("/ws/agent") as ws:
        ws.send_json({"protocol_version": 2, "client_id": str(uuid.uuid4()), "submission_id": str(uuid.uuid4()), "type": "start", "prompt": "demo", "workspace": "test", "provider": "demo"})
        while True:
            event = ws.receive_json()
            if event["type"] == "session":
                session_id = event["session_id"]
            if event["type"] == "tool_call":
                ws.send_json({"type": "cancel"})
            if event["type"] == "done":
                break
    history = http.get(f"/api/sessions/{session_id}", params={"workspace": "test"}).json()
    assert history["events"][-1]["role"] == "system"


def test_browser_missing_selector_fails_clearly(client):
    http, _ = client
    http.put("/api/browser/config", json={"response_selector": ""})
    with http.websocket_connect("/ws/agent") as ws:
        ws.send_json({"protocol_version": 2, "client_id": str(uuid.uuid4()), "submission_id": str(uuid.uuid4()), "type": "start", "prompt": "fix", "workspace": "test", "provider": "browser"})
        events = []
        while True:
            event = ws.receive_json()
            events.append(event)
            if event["type"] == "done":
                break
        assert any(event["type"] == "error" and "selector" in event["message"] for event in events)
        assert not any(event["type"] == "tool_call" for event in events)


def test_protocol_rejects_unrecognized_actions():
    assert parse_action('```json\n{"type":"final","message":"OK"}\n```').message == "OK"
    for raw in ('hello', '{"type":"tool","tool":"delete_all","args":{}}', '{"type":"tool"}', '{"type":"final","args":{"command":"evil"}}', 'prefix {"type":"final","message":"x"}'):
        with pytest.raises(ValueError):
            parse_action(raw)


def test_protocol_guides_run_command_out_of_tools_batch():
    assert 'run_command' not in build_system_prompt("edit")
    assert 'never put run_command inside "type":"tools"' in build_system_prompt("agent")
    assert 'NEVER inside "type":"tools"' in build_mode_upgrade_prompt("chat", "agent")
    bad_batch = json.dumps({
        "protocol_version": 2,
        "request_id": "abc123",
        "type": "tools",
        "message": "mixed",
        "calls": [
            {"tool": "list_files", "args": {"path": "."}},
            {"tool": "run_command", "args": {"command": "git status"}},
        ],
    })
    with pytest.raises(ValueError) as exc_info:
        parse_action(bad_batch, "abc123")
    hint = format_repair_hint(exc_info.value)
    assert '"type":"tools"' in hint
    assert "run_command" in hint
    assert '"type":"tool"' in hint


@pytest.mark.parametrize('language,extension,command', [('python', '.py', 'python '), ('typescript', '.ts', 'node --experimental-strip-types '), ('javascript', '.js', 'node ')])
def test_demo_language_matches_file_and_runtime(client, language, extension, command):
    http, _ = client
    with http.websocket_connect('/ws/agent') as ws:
        ws.send_json({'type': 'start', 'protocol_version': 2, 'client_id': str(uuid.uuid4()), 'submission_id': str(uuid.uuid4()),
                      'prompt': 'demo', 'workspace': 'language-fixture', 'provider': 'demo', 'demo_language': language})
        while True:
            event = ws.receive_json()
            if event['type'] == 'tool_call':
                if event['tool'] == 'write_file':
                    assert event['args']['path'].endswith(extension)
                if event['tool'] == 'run_command':
                    assert event['args']['command'].startswith(command)
                ws.send_json({'type': 'tool_result', 'id': event['id'], 'fingerprint': event['fingerprint'], 'result': {'ok': True}})
            if event['type'] == 'done':
                break


def test_edit_file_protocol_and_editor_context_in_history(client):
    valid_hash = 'a' * 64
    action = parse_action(json.dumps({
        'type': 'tool', 'protocol_version': 2, 'message': 'Sửa hàm',
        'tool': 'edit_file',
        'args': {'path': 'src/app.py', 'old_text': 'x = 1', 'new_text': 'x = 2', 'expected_sha256': valid_hash},
    }))
    assert action.tool == 'edit_file'
    assert action.args['replace_all'] is False
    with pytest.raises(ValueError):
        parse_action(json.dumps({
            'type': 'tool', 'protocol_version': 2, 'tool': 'edit_file',
            'args': {'path': '../escape.py', 'old_text': 'a', 'new_text': 'b', 'expected_sha256': valid_hash},
        }))

    http, _ = client
    with http.websocket_connect('/ws/agent') as ws:
        ws.send_json({
            'type': 'start', 'protocol_version': 2, 'client_id': str(uuid.uuid4()), 'submission_id': str(uuid.uuid4()),
            'prompt': 'Sửa lỗi ở đoạn này', 'workspace': 'ctx-workspace', 'provider': 'demo',
            'active_file': 'src/app.py',
            'selection': {'path': 'src/app.py', 'start_line': 10, 'end_line': 12, 'text': 'return a + b'},
            'diagnostics': [{'path': 'src/app.py', 'line': 11, 'severity': 'error', 'message': 'NameError: b is not defined', 'source': 'pyright'}],
        })
        while True:
            event = ws.receive_json()
            if event['type'] == 'session':
                session_id = event['session_id']
            if event['type'] == 'tool_call':
                ws.send_json({'type': 'tool_result', 'id': event['id'], 'fingerprint': event['fingerprint'], 'result': {'ok': True}})
            if event['type'] == 'done':
                break
    history = http.get(f'/api/sessions/{session_id}', params={'workspace': 'ctx-workspace'}).json()
    user_event = history['events'][0]['data']
    assert user_event['selection']['start_line'] == 10
    assert user_event['selection']['text'] == 'return a + b'
    assert user_event['diagnostics'][0]['message'] == 'NameError: b is not defined'


def test_chat_mode_blocks_write_and_command_and_stores_attached_files(client):
    http, _ = client
    tool_calls = []
    blocked_results = []
    with http.websocket_connect('/ws/agent') as ws:
        ws.send_json({
            'type': 'start', 'protocol_version': 2, 'client_id': str(uuid.uuid4()), 'submission_id': str(uuid.uuid4()),
            'prompt': 'Chỉ đọc và giải thích', 'workspace': 'chat-mode-ws', 'provider': 'demo', 'mode': 'chat',
            'attached_files': [{'path': 'README.md', 'content': '# Demo'}],
        })
        while True:
            event = ws.receive_json()
            if event['type'] == 'session':
                session_id = event['session_id']
            if event['type'] == 'tool_call':
                tool_calls.append(event['tool'])
                ws.send_json({'type': 'tool_result', 'id': event['id'], 'fingerprint': event['fingerprint'], 'result': {'ok': True}})
            if event['type'] == 'tool_result' and not event['result']['ok']:
                blocked_results.append(event['tool'])
            if event['type'] == 'done':
                break
    assert tool_calls == ['list_files']
    assert 'write_file' in blocked_results
    history = http.get(f'/api/sessions/{session_id}', params={'workspace': 'chat-mode-ws'}).json()
    assert history['events'][0]['data']['mode'] == 'chat'
    assert history['events'][0]['data']['attached_files'][0]['path'] == 'README.md'


def test_reasoning_before_fenced_json_and_clean_xml_delta():
    raw = 'Cần kiểm tra lỗi exit_code=1 trước khi sửa.\n```json\n{"protocol_version":2,"request_id":"abc123def456","type":"final","message":"Ví dụ:\\n```python\\nprint(1)\\n```"}\n```'
    action = parse_action(raw, 'abc123def456')
    assert action.type == 'final'
    assert '```python\nprint(1)\n```' in action.message
    assert extract_thought(raw, 'abc123def456') == 'Cần kiểm tra lỗi exit_code=1 trước khi sửa.'

    history = [
        {'id': 1, 'role': 'user', 'data': {'prompt': 'Kiểm tra app', 'mode': 'agent', 'environment': 'Linux WSL (Ubuntu, bash)', 'active_file': 'app.py'}},
        {'id': 2, 'role': 'assistant', 'data': {'type': 'tool', 'tool': 'run_command', 'args': {'command': 'pytest'}}},
        {'id': 3, 'role': 'tool', 'data': {'tool': 'run_command', 'ok': False, 'exit_code': 1, 'output': 'AssertionError', 'cancelled': False, 'timed_out': False}},
    ]
    boot = context_payload(history, cursor=0, bootstrap=True)
    assert '<environment>Linux WSL (Ubuntu, bash)</environment>' in boot
    assert '<user_request mode="agent" active_file="app.py">' in boot
    assert '<tool_result tool="run_command" ok="false" exit_code="1">' in boot
    assert 'cancelled' not in boot

    delta = context_payload(history, cursor=1, bootstrap=False)
    assert '<assistant_action' not in delta
    assert '<tool_result tool="run_command" ok="false" exit_code="1">' in delta


def test_websocket_start_accepts_large_attached_files(client):
    http, _ = client
    large_content = 'x = 1\n' * 3800  # ~22.8KB > old 20KB limit
    with http.websocket_connect('/ws/agent') as ws:
        ws.send_json({
            'type': 'start', 'protocol_version': 2, 'client_id': str(uuid.uuid4()), 'submission_id': str(uuid.uuid4()),
            'prompt': 'Kiểm tra file lớn đính kèm', 'workspace': 'large-attach-ws', 'provider': 'demo', 'mode': 'chat',
            'attached_files': [{'path': 'big.py', 'content': large_content}],
        })
        while True:
            event = ws.receive_json()
            if event['type'] == 'session':
                session_id = event['session_id']
            if event['type'] == 'tool_call':
                ws.send_json({'type': 'tool_result', 'id': event['id'], 'fingerprint': event['fingerprint'], 'result': {'ok': True}})
            if event['type'] == 'done':
                break
    history = http.get(f'/api/sessions/{session_id}', params={'workspace': 'large-attach-ws'}).json()
    assert len(history['events'][0]['data']['attached_files'][0]['content']) == len(large_content)


def test_batch_readonly_tools_validation_and_execution(tmp_path):
    from backend.app import MAX_STEPS_CAP, StartMessage, create_app
    from backend.config import Settings
    from backend.protocol import Action
    from fastapi.testclient import TestClient

    raw_batch = '''Đọc 2 file cùng lúc.
```json
{"protocol_version":2,"request_id":"req-batch-01","type":"tools","message":"Đọc a và b","calls":[{"tool":"read_file","args":{"path":"a.py"}},{"tool":"read_file","args":{"path":"b.py"}}]}
```'''
    action = parse_action(raw_batch, 'req-batch-01')
    assert action.type == 'tools'
    assert len(action.calls) == 2
    assert [c.args['path'] for c in action.calls] == ['a.py', 'b.py']

    # Mutating tools MUST be rejected inside batch "tools"
    bad_batch = '```json\n{"protocol_version":2,"request_id":"req-batch-02","type":"tools","calls":[{"tool":"run_command","args":{"command":"echo hi"}}]}\n```'
    with pytest.raises(ValueError):
        parse_action(bad_batch, 'req-batch-02')

    # Workspace files context rendering
    boot = context_payload([{'id': 1, 'role': 'user', 'data': {'prompt': 'Hi', 'workspace_files': ['a.py', 'b.py']}}], bootstrap=True)
    assert '<workspace_files>\na.py\nb.py\n</workspace_files>' in boot

    # End-to-end RunManager execution of a read-only batch over WebSocket
    class BatchProvider:
        async def generate(self, history, step):
            import asyncio
            await asyncio.sleep(0.01)
            if step == 0:
                return Action(type='tools', message='Đọc 2 file', calls=[
                    {'tool': 'read_file', 'args': {'path': 'a.py'}},
                    {'tool': 'read_file', 'args': {'path': 'b.py'}},
                ])
            return Action(type='final', message='Đã đọc xong cả 2 file.')

    settings = Settings(tmp_path / 'batch-data')
    app = create_app(settings, provider_override=BatchProvider())
    with TestClient(app, headers={'Authorization': 'Bearer ' + settings.token}) as http:
        with http.websocket_connect('/ws/agent') as ws:
            ws.send_json({
                'type': 'start', 'protocol_version': 2, 'client_id': str(uuid.uuid4()), 'submission_id': str(uuid.uuid4()),
                'prompt': 'Đọc a và b', 'workspace': str(tmp_path), 'provider': 'demo', 'mode': 'chat',
                'workspace_files': ['a.py', 'b.py'],
            })
            seen_paths = []
            final_msg = ''
            while True:
                ev = ws.receive_json()
                if ev['type'] == 'tool_call':
                    seen_paths.append(ev['args']['path'])
                    ws.send_json({'type': 'tool_result', 'id': ev['id'], 'fingerprint': ev['fingerprint'], 'result': {'ok': True, 'content': 'ok'}})
                if ev['type'] == 'final':
                    final_msg = ev['message']
                if ev['type'] == 'done':
                    break
            assert seen_paths == ['a.py', 'b.py']
            assert final_msg == 'Đã đọc xong cả 2 file.'


def test_muse_action_unescaped_block_and_partial_stream_preview():
    from backend.protocol import extract_partial_final_message, looks_like_protocol_attempt

    h = 'a' * 64
    raw = (
        'Sửa regex phức tạp không cần escape JSON.\n'
        '````muse_action\n'
        'protocol_version: 2\n'
        'request_id: req-ma-01\n'
        'type: tool\n'
        'tool: edit_file\n'
        'message: Cập nhật regex\n'
        'path: src/fmt.js\n'
        f'expected_sha256: {h}\n'
        'replace_all: false\n'
        'BEGIN_ARG: old_text\n'
        'const re = /\\d+/;\n'
        'END_ARG\n'
        'BEGIN_ARG: new_text\n'
        'const re = /\\d+/;\n'
        'const sample = "a & <b> \\\\ path";\n'
        '```json\n{"nested":"ok"}\n```\n'
        'END_ARG\n'
        '````'
    )
    act = parse_action(raw, 'req-ma-01')
    assert act.type == 'tool'
    assert act.tool == 'edit_file'
    assert act.args['path'] == 'src/fmt.js'
    assert act.args['expected_sha256'] == h
    assert '```json\n{"nested":"ok"}\n```' in act.args['new_text']
    assert '"a & <b> \\\\ path"' in act.args['new_text']
    assert extract_thought(raw, 'req-ma-01') == 'Sửa regex phức tạp không cần escape JSON.'

    # Unwrapped DOM <pre><code> extraction (without outer fences) with null sha256 for new file
    dom_raw = (
        'protocol_version: 2\n'
        'request_id: req-ma-02\n'
        'type: tool\n'
        'tool: write_file\n'
        'message: Tạo file mới\n'
        'path: hello.js\n'
        'expected_sha256: null\n'
        'BEGIN_ARG: content\n'
        'console.log("hi\\n");\n'
        'END_ARG'
    )
    act2 = parse_action(dom_raw, 'req-ma-02')
    assert act2.tool == 'write_file'
    assert act2.args['expected_sha256'] is None
    assert act2.args['content'] == 'console.log("hi\\n");'

    # Path traversal in muse_action is still rejected
    with pytest.raises(ValueError):
        parse_action(dom_raw.replace('path: hello.js', 'path: ../evil.js'), 'req-ma-02')

    # Partial final JSON message decoding for live streaming
    partial = '{"protocol_version":2,"request_id":"x","type":"final","message":"Dòng 1\\nDòng \\"2\\" đang gõ\\'
    assert extract_partial_final_message(partial) == 'Dòng 1\nDòng "2" đang gõ'
    assert extract_partial_final_message('{"type":"tool","tool":"read_file"}') is None
    assert looks_like_protocol_attempt('```muse_action\nprotocol_version: 2') is True
    assert looks_like_protocol_attempt('Xin chào, mình có thể giúp gì?') is False


def test_prompt_v2_mode_layers_upgrade_and_project_instructions(client):
    from backend.protocol import SYSTEM_PROMPT, build_mode_upgrade_prompt, build_system_prompt

    chat_p = build_system_prompt('chat')
    edit_p = build_system_prompt('edit')
    agent_p = build_system_prompt('agent')

    for tag in ('<role>', '<protocol>', '<tools>', '<workflow>', '<constraints>', 'Never use cloud/VM tools'):
        assert tag in chat_p
        assert tag in edit_p
        assert tag in agent_p

    assert 'edit_file' not in chat_p
    assert 'write_file' not in chat_p
    assert 'run_command' not in chat_p
    assert 'muse_action' not in chat_p
    assert len(chat_p) < len(agent_p)

    assert 'edit_file' in edit_p and 'write_file' in edit_p
    assert 'run_command' not in edit_p
    assert 'run_command' in agent_p
    assert 'Verification:' in agent_p
    assert agent_p == SYSTEM_PROMPT

    up_chat_agent = build_mode_upgrade_prompt('chat', 'agent')
    assert '<mode_upgrade from="chat" to="agent">' in up_chat_agent
    assert 'edit_file' in up_chat_agent
    assert 'run_command' in up_chat_agent
    assert 'muse_action' in up_chat_agent

    up_chat_edit = build_mode_upgrade_prompt('chat', 'edit')
    assert 'edit_file' in up_chat_edit
    assert 'run_command' not in up_chat_edit

    assert build_mode_upgrade_prompt('agent', 'chat') == ''
    assert build_mode_upgrade_prompt('agent', 'agent') == ''

    hist = [{'id': 1, 'role': 'user', 'data': {'prompt': 'Hi', 'project_instructions': '[Source: AGENTS.md]\nRun tests via pytest.'}}]
    boot = context_payload(hist, bootstrap=True)
    delta = context_payload(hist, cursor=0, bootstrap=False)
    assert '<project_instructions>\n[Source: AGENTS.md]\nRun tests via pytest.\n</project_instructions>' in boot
    assert '<project_instructions>' not in delta

    http, _ = client
    with http.websocket_connect('/ws/agent') as ws:
        ws.send_json({
            'type': 'start', 'protocol_version': 2, 'client_id': str(uuid.uuid4()), 'submission_id': str(uuid.uuid4()),
            'prompt': 'Kiểm tra prompt v2', 'workspace': 'prompt-v2-ws', 'provider': 'demo', 'mode': 'agent',
            'project_instructions': '[Source: AGENTS.md]\nAlways verify.',
        })
        while True:
            ev = ws.receive_json()
            if ev['type'] == 'session':
                session_id = ev['session_id']
            if ev['type'] == 'tool_call':
                ws.send_json({'type': 'tool_result', 'id': ev['id'], 'fingerprint': ev['fingerprint'], 'result': {'ok': True}})
            if ev['type'] == 'done':
                break
    saved_hist = http.get(f'/api/sessions/{session_id}', params={'workspace': 'prompt-v2-ws'}).json()
    assert saved_hist['events'][0]['data']['project_instructions'] == '[Source: AGENTS.md]\nAlways verify.'


def test_ephemeral_progress_skips_db_and_live_runtime_cleaned_up(tmp_path):
    from backend.app import MAX_STEPS_CAP, StartMessage, create_app
    from backend.config import Settings
    from backend.protocol import Action

    class ProgressProvider:
        async def generate(self, history, step, request_id=None, progress=None, mode='agent'):
            import asyncio
            if progress:
                progress({'type': 'progress', 'characters': 15, 'preview': 'Đang gõ...'})
            await asyncio.sleep(0.02)
            return Action(type='final', message='Xong.')

    settings = Settings(tmp_path / 'ephemeral-data')
    app = create_app(settings)
    app.state.manager.browser = ProgressProvider()
    # Force provider is self.browser path without Playwright
    app.state.manager.override = None
    # Patch begin_run / end_run on ProgressProvider
    async def _noop(*_a, **_kw): return None
    app.state.manager.browser.begin_run = _noop
    app.state.manager.browser.end_run = _noop
    class _Page: url = 'https://muse.ai/thread/1'
    app.state.manager.browser.page = _Page()
    app.state.manager.browser.cursor = 0

    with TestClient(app, headers={'Authorization': 'Bearer ' + settings.token}) as http:
        with http.websocket_connect('/ws/agent') as ws:
            ws.send_json({
                'type': 'start', 'protocol_version': 2, 'client_id': str(uuid.uuid4()), 'submission_id': str(uuid.uuid4()),
                'prompt': 'test stream', 'workspace': str(tmp_path), 'provider': 'browser', 'mode': 'chat',
            })
            got_progress = False
            run_id = None
            seen_types = []
            while True:
                ev = ws.receive_json()
                seen_types.append(ev['type'])
                if ev.get('run_id'):
                    run_id = ev['run_id']
                if ev['type'] == 'progress':
                    got_progress = True
                    assert 'seq' not in ev
                if ev['type'] == 'done':
                    break
        assert got_progress
        assert seen_types.index('progress') < seen_types.index('final')
        assert 'progress' not in seen_types[seen_types.index('final'):]
        assert run_id is not None
        persisted = app.state.db.replay(run_id)
        assert all(ev['type'] != 'progress' for ev in persisted)
        assert run_id not in app.state.manager.live


def test_backend_regression_guards(client, tmp_path):
    http, settings = client
    # 1. parse_action rejects non-object JSON with ValueError (not AttributeError)
    with pytest.raises(ValueError):
        parse_action('[]')

    # 2. IPv6 loopback Host header is accepted; malformed port is rejected
    assert http.get('/api/status', headers={'Host': '[::1]:8766'}).status_code == 200
    assert http.get('/api/status', headers={'Host': 'localhost:evil'}).status_code == 401

    # 3. Late tool_phase on a terminal run does not revert run status
    app = http.app
    ws_dir = str(tmp_path / 'LateWs')
    sid = app.state.db.session(ws_dir, 'late', 'demo')
    rid = str(uuid.uuid4())
    app.state.db.create_run(rid, 'c' * 20, 's' * 20, sid, ws_dir, '{}', '2026-01-01T00:00:00Z')
    app.state.db.state(rid, 'cancelled')
    cid = str(uuid.uuid4())
    app.state.db.insert_tool_call(cid, rid, json.dumps({'id': cid, 'fingerprint': 'fp'}))
    rt = app.state.manager.runtime(rid)
    rt.owner = 'owner-1'
    with pytest.raises(ValueError, match='kết thúc'):
        app.state.manager.accept(rid, 'owner-1', {'type': 'tool_phase', 'id': cid, 'fingerprint': 'fp', 'phase': 'executing_tool'})
    assert app.state.db.run(rid)['status'] == 'cancelled'


def test_max_steps_mode_defaults_and_step_limit_checkpoint(tmp_path):
    from pydantic import ValidationError

    base = {
        'type': 'start',
        'prompt': 'Kiểm tra',
        'workspace': str(tmp_path),
        'client_id': 'c' * 20,
        'submission_id': 's' * 20,
        'protocol_version': 2,
    }
    assert StartMessage.model_validate({**base, 'mode': 'chat'}).max_steps == 10
    assert StartMessage.model_validate({**base, 'mode': 'edit'}).max_steps == 20
    assert StartMessage.model_validate({**base, 'mode': 'agent'}).max_steps == 30
    assert StartMessage.model_validate({**base, 'mode': 'agent', 'max_steps': MAX_STEPS_CAP}).max_steps == 50

    with pytest.raises(ValidationError):
        StartMessage.model_validate({**base, 'max_steps': 0})
    with pytest.raises(ValidationError):
        StartMessage.model_validate({**base, 'max_steps': MAX_STEPS_CAP + 1})

    class LoopProvider:
        async def generate(self, history, step):
            return Action(type='tool', tool='list_files', args={'path': '.'}, message='Liệt kê file')

    settings = Settings(tmp_path / 'data')
    with TestClient(create_app(settings, provider_override=LoopProvider())) as http:
        http.headers['Authorization'] = 'Bearer ' + settings.token
        events = []
        with http.websocket_connect('/ws/agent', headers={'Authorization': 'Bearer ' + settings.token}) as ws:
            ws.send_json({**base, 'mode': 'agent', 'max_steps': 1})
            while True:
                ev = ws.receive_json()
                events.append(ev)
                if ev['type'] == 'tool_call':
                    ws.send_json({'type': 'tool_started', 'id': ev['id'], 'fingerprint': ev['fingerprint']})
                    ws.send_json({'type': 'tool_result', 'id': ev['id'], 'fingerprint': ev['fingerprint'], 'result': {'ok': True, 'files': []}})
                if ev['type'] == 'done':
                    break
        assert any(ev['type'] == 'step_limit' and ev['steps'] == 1 for ev in events)
        assert not any(ev['type'] == 'error' for ev in events)
        done = next(ev for ev in events if ev['type'] == 'done')
        assert done['state'] == 'completed'
        sid = next(ev['session_id'] for ev in events if ev['type'] == 'session')
        hist = http.get(f'/api/sessions/{sid}', params={'workspace': str(tmp_path)}).json()['events']
        assert any(item['role'] == 'system' and item['data'].get('kind') == 'step_limit' for item in hist)


def test_quota_and_wake_endpoints_auth_and_busy_guards(tmp_path):
    settings = Settings(tmp_path / 'data')
    with TestClient(create_app(settings)) as http:
        assert http.post('/api/browser/quota').status_code == 401
        assert http.post('/api/browser/wake').status_code == 401

        http.headers['Authorization'] = 'Bearer ' + settings.token
        status = http.get('/api/status').json()
        assert 'quota' in status
        assert 'session_info' in status

        http.app.state.browser.busy = True
        try:
            assert http.post('/api/browser/quota').status_code == 409
            assert http.post('/api/browser/wake').status_code == 409
            assert http.post('/api/browser/open').status_code == 409

            class _FakePage:
                def __init__(self):
                    self.front = 0
                def is_closed(self):
                    return False
                async def bring_to_front(self):
                    self.front += 1

            fake_page = _FakePage()
            http.app.state.browser.page = fake_page
            res = http.post('/api/browser/open')
            assert res.status_code == 200
            assert res.json().get('focused') is True
            assert fake_page.front == 1
        finally:
            http.app.state.browser.page = None
            http.app.state.browser.busy = False


def test_mode_upgrade_teaches_final_and_loop_guard_nudges(tmp_path):
    assert '"type":"final"' in build_mode_upgrade_prompt('chat', 'edit')
    assert '"type":"final"' in build_mode_upgrade_prompt('chat', 'agent')

    seen_notes = []

    class RepeatProvider:
        async def generate(self, history, step):
            if step in (0, 1):
                return Action(type='tools', message='Đọc', calls=[{'tool': 'read_file', 'args': {'path': 'a.py'}, 'message': 'Đọc a.py'}])
            if step == 2:
                seen_notes.append(len([e for e in history if e['role'] == 'system' and '"type":"final"' in str(e['data'].get('message', ''))]))
                return Action(type='tool', message='Sửa', tool='write_file', args={'path': 'a.py', 'content': 'x=1\n', 'expected_sha256': None})
            if step == 3:
                return Action(type='tools', message='Đọc sau sửa', calls=[{'tool': 'read_file', 'args': {'path': 'a.py'}, 'message': 'Đọc a.py'}])
            return Action(type='final', message='Xong')

    settings = Settings(tmp_path / 'data')
    with TestClient(create_app(settings, provider_override=RepeatProvider())) as http:
        http.headers['Authorization'] = 'Bearer ' + settings.token
        sid = None
        with http.websocket_connect('/ws/agent', headers={'Authorization': 'Bearer ' + settings.token}) as ws:
            ws.send_json({
                'type': 'start',
                'prompt': 'test loop guard',
                'workspace': str(tmp_path),
                'mode': 'edit',
                'client_id': 'c' * 20,
                'submission_id': 's' * 20,
                'protocol_version': 2,
            })
            while True:
                ev = ws.receive_json()
                if ev['type'] == 'session':
                    sid = ev['session_id']
                if ev['type'] == 'tool_call':
                    ws.send_json({'type': 'tool_started', 'id': ev['id'], 'fingerprint': ev['fingerprint']})
                    ws.send_json({'type': 'tool_result', 'id': ev['id'], 'fingerprint': ev['fingerprint'], 'result': {'ok': True, 'content': 'x=1'}})
                if ev['type'] == 'done':
                    break
        assert seen_notes == [1]
        hist = http.get(f'/api/sessions/{sid}', params={'workspace': str(tmp_path)}).json()['events']
        notes = [e for e in hist if e['role'] == 'system' and '"type":"final"' in str(e['data'].get('message', ''))]
        assert len(notes) == 1


def test_group2_headless_attachments_and_openai_gateway(tmp_path):
    from backend.config import BrowserSettings

    png_b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    assert BrowserSettings().headless is False
    assert BrowserSettings(headless=True).headless is True

    class MockOpenAiProvider:
        async def generate(self, history, step):
            return Action(type='final', message='ok')

        async def chat_complete(self, prompt, attachment_paths=None, on_delta=None):
            assert 'Hello Muse' in prompt
            if on_delta:
                on_delta('Xin ')
                on_delta('chào!')
            return {'text': 'Xin chào!', 'prompt_tokens': 4, 'completion_tokens': 3, 'total_tokens': 7}

    settings = Settings(tmp_path / 'data')
    with TestClient(create_app(settings, provider_override=MockOpenAiProvider())) as http:
        assert http.get('/v1/models').status_code == 401
        assert http.post('/api/attachments', json={'images': []}).status_code == 401

        http.headers['Authorization'] = 'Bearer ' + settings.token

        # Bad MIME rejected
        bad = http.post('/api/attachments', json={'images': [{'name': 'a.txt', 'mime': 'text/plain', 'data_b64': 'aGVsbG8='}]})
        assert bad.status_code == 400

        # Partial batch failure writes 0 files in tmp-uploads
        partial = http.post('/api/attachments', json={
            'images': [
                {'name': 'ok.png', 'mime': 'image/png', 'data_b64': png_b64},
                {'name': 'bad.png', 'mime': 'image/png', 'data_b64': 'not-base64!!!'},
            ],
        })
        assert partial.status_code == 400
        assert list(http.app.state.browser.attachments.root_dir.iterdir()) == []

        # Valid PNG staged and resolved (".." sanitized)
        ok = http.post('/api/attachments', json={'images': [{'name': '..', 'mime': 'image/png', 'data_b64': png_b64}]})
        assert ok.status_code == 200
        ref = ok.json()['attachments'][0]
        assert ref['name'] == 'image.png'
        assert len(http.app.state.browser.attachments.resolve_ids([ref])) == 1
        http.app.state.browser.attachments.remove_ids([ref])
        with pytest.raises(ValueError, match='không còn tồn tại'):
            http.app.state.browser.attachments.resolve_ids([ref])

        # /v1/models
        models = http.get('/v1/models')
        assert models.status_code == 200
        assert any(m['id'] == 'muse-spark' for m in models.json()['data'])

        # /v1/chat/completions non-stream with data URL image & assistant content=None
        comp = http.post('/v1/chat/completions', json={
            'model': 'muse-spark',
            'stream': False,
            'messages': [
                {'role': 'assistant', 'content': None},
                {
                    'role': 'user',
                    'content': [
                        {'type': 'text', 'text': 'Hello Muse'},
                        {'type': 'image_url', 'image_url': {'url': f'data:image/png;base64,{png_b64}'}},
                    ],
                },
            ],
        })
        assert comp.status_code == 200
        assert comp.json()['choices'][0]['message']['content'] == 'Xin chào!'
        assert comp.json()['usage']['total_tokens'] == 7

        # SSRF non-data URL rejected
        ssrf = http.post('/v1/chat/completions', json={
            'model': 'muse-spark',
            'messages': [{'role': 'user', 'content': [{'type': 'image_url', 'image_url': {'url': 'http://169.254.169.254/latest'}}]}],
        })
        assert ssrf.status_code == 400

        # /v1/chat/completions streaming SSE
        with http.stream('POST', '/v1/chat/completions', json={
            'model': 'muse-spark',
            'stream': True,
            'stream_options': {'include_usage': True},
            'messages': [{'role': 'user', 'content': 'Hello Muse'}],
        }) as stream_res:
            assert stream_res.status_code == 200
            body = ''.join(stream_res.iter_text())
        assert '"content": "Xin "' in body or '"content":"Xin "' in body
        assert '"finish_reason": "stop"' in body or '"finish_reason":"stop"' in body
        assert '"total_tokens": 7' in body or '"total_tokens":7' in body
        assert 'data: [DONE]' in body

        # Busy guard returns 409 when using real browser, and DeliveryUnknown returns 502 (not 400)
        from backend.providers import DeliveryUnknown

        class _DeliveryErrProvider:
            async def generate(self, history, step):
                return Action(type='final', message='ok')
            async def chat_complete(self, prompt, attachment_paths=None, on_delta=None):
                raise DeliveryUnknown('Không rõ trạng thái gửi')

        app2 = create_app(Settings(tmp_path / 'data2'))
        with TestClient(app2, headers={'Authorization': 'Bearer ' + app2.state.settings.token}) as http2:
            http2.app.state.browser.busy = True
            busy_res = http2.post('/v1/chat/completions', json={'model': 'muse-spark', 'messages': [{'role': 'user', 'content': 'hi'}]})
            assert busy_res.status_code == 409

        app3 = create_app(Settings(tmp_path / 'data3'), provider_override=_DeliveryErrProvider())
        with TestClient(app3, headers={'Authorization': 'Bearer ' + app3.state.settings.token}) as http3:
            err_res = http3.post('/v1/chat/completions', json={'model': 'muse-spark', 'messages': [{'role': 'user', 'content': 'hi'}]})
            assert err_res.status_code == 502
            assert err_res.json()['error']['type'] == 'server_error'


def test_workflow_layer1_plan_execute_verify_and_sqlite_persistence(tmp_path):
    from backend.workflow import (
        detect_workflow_trigger,
        evaluate_execute_final,
        parse_workflow_plan,
        record_tool_outcome,
        start_execute_phase,
    )

    assert detect_workflow_trigger('/workflow   Sửa bug') == ('plan', 'Sửa bug')
    assert detect_workflow_trigger('Hỏi nhanh') == (None, 'Hỏi nhanh')

    parsed = parse_workflow_plan(
        "### Mục tiêu\nSửa app.py\n### Các bước thực hiện\n1. Sửa `app.py`\n2. Chạy pytest\n### File dự kiến sửa\n- `app.py`\n### Kiểm thử\npytest -q",
        'fallback',
    )
    assert len(parsed['steps']) == 2
    assert parsed['files'] == ['app.py']
    assert parsed['verify_hint'] == 'pytest -q'

    # Fast path: verified before final -> 0 extra verify passes
    fast_wf = start_execute_phase(None, 'Fast')
    assert record_tool_outcome(fast_wf, 'write_file', {'path': 'a.py'}, {'ok': True}) is True
    assert record_tool_outcome(fast_wf, 'run_command', {'command': 'pytest'}, {'ok': True, 'exit_code': 0}) is True
    decision, _ = evaluate_execute_final(fast_wf)
    assert decision == 'complete'
    assert fast_wf['verify_attempts'] == 0

    class WfMockProvider:
        def __init__(self):
            self.verify_ran = False

        async def generate(self, history, step):
            is_plan = any('Workflow Phase: PLAN' in str(e['data'].get('message', '')) for e in history if e['role'] == 'system')
            has_verify = any('VERIFY GATE' in str(e['data'].get('message', '')) for e in history if e['role'] == 'system')
            if is_plan and not any('Workflow Phase: EXECUTE' in str(e['data'].get('message', '')) for e in history if e['role'] == 'system'):
                return Action(
                    type='final',
                    message='### Mục tiêu\nSửa app.py\n### Các bước thực hiện\n1. Sửa `app.py`\n2. Kiểm tra\n### File dự kiến sửa\n- `app.py`\n### Kiểm thử\npytest -q',
                )
            if has_verify:
                if not self.verify_ran:
                    self.verify_ran = True
                    return Action(type='tool', tool='run_command', args={'command': 'pytest -q', 'cwd': '.', 'timeout_seconds': 30}, message='Chạy test')
                return Action(type='final', message='Đã sửa và verify xong.')
            if step == 0:
                return Action(type='tool', tool='write_file', args={'path': 'app.py', 'content': 'x=1\n', 'expected_sha256': None}, message='Sửa app.py')
            return Action(type='final', message='Xong lần đầu.')

    provider = WfMockProvider()
    settings = Settings(tmp_path / 'wf-data')
    ws_dir = str(tmp_path / 'ws')
    with TestClient(create_app(settings, provider_override=provider), headers={'Authorization': 'Bearer ' + settings.token}) as http:
        sid = None
        plan_events = []
        with http.websocket_connect('/ws/agent') as ws:
            ws.send_json({
                'type': 'start', 'protocol_version': 2, 'client_id': 'c' * 20, 'submission_id': 'p' * 20,
                'prompt': '/workflow Sửa app.py', 'workspace': ws_dir, 'provider': 'demo', 'mode': 'agent',
            })
            while True:
                ev = ws.receive_json()
                plan_events.append(ev)
                if ev['type'] == 'session':
                    sid = ev['session_id']
                if ev['type'] == 'done':
                    break
        assert any(e['type'] == 'workflow_plan' and e['workflow']['phase'] == 'awaiting_approval' for e in plan_events)
        assert http.app.state.db.get_session(sid)['workflow_state']['phase'] == 'awaiting_approval'

        exec_events = []
        with http.websocket_connect('/ws/agent') as ws:
            ws.send_json({
                'type': 'start', 'protocol_version': 2, 'client_id': 'c' * 20, 'submission_id': 'e' * 20,
                'prompt': 'Thực thi kế hoạch đã duyệt.', 'workspace': ws_dir, 'provider': 'demo',
                'mode': 'agent', 'workflow': 'execute', 'session_id': sid,
            })
            while True:
                ev = ws.receive_json()
                exec_events.append(ev)
                if ev['type'] == 'tool_call':
                    ws.send_json({'type': 'tool_started', 'id': ev['id'], 'fingerprint': ev['fingerprint']})
                    ws.send_json({'type': 'tool_result', 'id': ev['id'], 'fingerprint': ev['fingerprint'], 'result': {'ok': True, 'exit_code': 0}})
                if ev['type'] == 'done':
                    break
        assert provider.verify_ran is True
        assert any(e['type'] == 'state' and e.get('state') == 'verifying' for e in exec_events)
        final_wf = http.app.state.db.get_session(sid)['workflow_state']
        assert final_wf['phase'] == 'completed'
        assert final_wf['verify_attempts'] == 1
        assert all(s['status'] == 'done' for s in final_wf['plan']['steps'])

        from backend.workflow import create_plan_state
        fresh_wf = create_plan_state('Mục tiêu mới', final_wf)
        assert fresh_wf['id'] != final_wf['id']
        assert fresh_wf['goal'] == 'Mục tiêu mới'
        assert fresh_wf['plan'] is None

        resumed_wf = start_execute_phase(
            {
                'id': 'wf-exec',
                'goal': 'G',
                'phase': 'execute',
                'plan': {'summary': 'S', 'steps': [{'id': 's1', 'title': 'a.py', 'status': 'done'}, {'id': 's2', 'title': 'b.py', 'status': 'in_progress'}]},
                'mutated_files': ['a.py'],
                'verified': False,
                'verify_attempts': 0,
            },
            'G',
        )
        assert resumed_wf['mutated_files'] == ['a.py']
        assert resumed_wf['plan']['steps'][0]['status'] == 'done'


# ---- read_file line ranges, tool-result rendering, and deterministic compaction ----

def _read_action(args):
    return Action.model_validate({'protocol_version': 2, 'type': 'tool', 'tool': 'read_file', 'args': args}).check()


def test_read_file_args_line_range_validation():
    assert _read_action({'path': 'a.py'}).args == {'path': 'a.py'}
    assert _read_action({'path': 'a.py', 'start_line': 3, 'end_line': 9}).args == {'path': 'a.py', 'start_line': 3, 'end_line': 9}
    assert _read_action({'path': 'a.py', 'start_line': 5}).args == {'path': 'a.py', 'start_line': 5}
    assert _read_action({'path': 'a.py', 'start_line': 4, 'end_line': 4}).args['end_line'] == 4
    for bad in ({'start_line': 0}, {'end_line': 0}, {'start_line': 1.5}, {'start_line': '2'}, {'start_line': 5, 'end_line': 4}, {'start_line': 1000001}):
        with pytest.raises(Exception):
            _read_action({'path': 'a.py', **bad})
    with pytest.raises(Exception):
        Action.model_validate({'protocol_version': 2, 'type': 'tool', 'tool': 'list_files', 'args': {'path': '.', 'start_line': 1}}).check()
    # write_file keeps its explicit null expected_sha256
    write = Action.model_validate({'protocol_version': 2, 'type': 'tool', 'tool': 'write_file', 'args': {'path': 'n.py', 'content': 'x', 'expected_sha256': None}}).check()
    assert write.args['expected_sha256'] is None


def test_muse_action_header_parses_line_range_as_int():
    raw = ('````muse_action\nprotocol_version: 2\nrequest_id: r1\ntype: tool\ntool: read_file\n'
           'message: doc\npath: a.py\nstart_line: 10\nend_line: 20\n````')
    action = parse_action(raw, 'r1')
    assert action.args == {'path': 'a.py', 'start_line': 10, 'end_line': 20}


def test_prompt_documents_line_range_read_file():
    prompt = build_system_prompt('agent')
    assert '"start_line":1, "end_line":200' in prompt and 'total_lines' in prompt
    assert 'nearby context' in prompt


def test_context_payload_renders_line_range_diagnostics_and_nearby_snippet():
    history = [
        {'id': 1, 'role': 'user', 'data': {'prompt': 'fix'}},
        {'id': 2, 'role': 'tool', 'data': {'tool': 'read_file', 'ok': True, 'path': 'a.py', 'sha256': 'a' * 64,
                                           'start_line': 5, 'end_line': 9, 'total_lines': 120, 'content': 'body'}},
        {'id': 3, 'role': 'tool', 'data': {'tool': 'search', 'ok': True, 'matches': [], 'match_lines': [3, 7, 11]}},
        {'id': 4, 'role': 'tool', 'data': {'tool': 'edit_file', 'ok': False, 'path': 'a.py', 'error': 'old_text not found',
                                           'nearby_snippet': 'x = 1\ny = 2', 'hint_start_line': 10, 'hint_end_line': 11}},
        {'id': 5, 'role': 'tool', 'data': {'tool': 'edit_file', 'ok': True, 'path': 'a.py', 'diagnostics_count': 2, 'diagnostics': [
            {'path': 'a.py', 'line': 3, 'severity': 'error', 'message': 'bad', 'source': 'ts'},
            {'path': 'a.py', 'line': 4, 'severity': 'warning', 'message': 'meh'}]}},
    ]
    out = context_payload(history)
    assert 'start_line="5" end_line="9" total_lines="120"' in out
    assert 'Matched lines: 3, 7, 11' in out
    assert '[Nearby context lines 10-11]:\nx = 1\ny = 2' in out
    assert 'diagnostics_count="2"' in out
    assert '[Post-edit diagnostics (2)]:\n- a.py:3 [error] bad (ts)\n- a.py:4 [warning] meh' in out
    assert 'meh (' not in out


def _long_history(n_pairs=12):
    history = [{'id': 1, 'role': 'user', 'data': {'prompt': 'Refactor   the\nparser', 'project_instructions': 'Use tabs.'}}]
    for i in range(n_pairs):
        history.append({'id': len(history) + 1, 'role': 'assistant', 'data': {'type': 'tool', 'tool': 'read_file', 'args': {'path': 'a.py'}, 'message': f'step {i}'}})
        history.append({'id': len(history) + 1, 'role': 'tool', 'data': {'tool': 'read_file', 'ok': True, 'path': 'a.py', 'sha256': f'{i:064x}', 'total_lines': 10 + i, 'content': 'c'}})
    history.append({'id': len(history) + 1, 'role': 'user', 'data': {'prompt': 'Now finish up'}})
    return history


def test_compaction_module_summary_sections_and_constants():
    from backend import compaction as c
    assert (c.COMPACT_EVENT_THRESHOLD, c.COMPACT_CHAR_THRESHOLD, c.KEEP_RECENT_EVENTS, c.MAX_COMPACTED_CHARS, c.AUTO_COMPACT_TURNS) == (14, 28000, 8, 8000, 16)
    old_sha, new_sha = 'a' * 64, 'b' * 64
    events = [
        {'id': 1, 'role': 'user', 'data': {'prompt': 'Fix  the bug'}},
        {'id': 2, 'role': 'assistant', 'data': {'type': 'tool', 'tool': 'read_file', 'args': {'path': 'a.py'}, 'message': 'reading'}},
        {'id': 3, 'role': 'tool', 'data': {'tool': 'read_file', 'ok': True, 'path': 'a.py', 'sha256': old_sha, 'total_lines': 42}},
        {'id': 4, 'role': 'tool', 'data': {'tool': 'edit_file', 'ok': False, 'path': 'a.py', 'error': 'sha256 mismatch', 'current_sha256': new_sha}},
        {'id': 5, 'role': 'tool', 'data': {'tool': 'write_file', 'ok': True, 'path': 'new.py', 'sha256': 'c' * 64, 'created': True}},
        {'id': 6, 'role': 'assistant', 'data': {'type': 'tool', 'tool': 'run_command', 'args': {'command': 'pytest -q'}}},
        {'id': 7, 'role': 'tool', 'data': {'tool': 'run_command', 'ok': False, 'exit_code': 1, 'output': '\nFAILED test_x\nmore'}},
        {'id': 8, 'role': 'tool', 'data': {'tool': 'edit_file', 'ok': True, 'path': 'b.py', 'sha256': 'd' * 64, 'diagnostics': [{'path': 'b.py', 'line': 2, 'severity': 'error', 'message': 'oops'}]}},
        {'id': 9, 'role': 'assistant', 'data': {'type': 'final', 'message': 'Done   part one'}},
    ]
    out = c.compact_events(events, total_events=20)
    assert out.startswith('<compacted_history compacted_events="9" total_events="20">\n') and out.endswith('</compacted_history>')
    assert '<goals>\n- Fix the bug\n</goals>' in out
    assert f'- a.py [read] sha256={new_sha} lines=42' in out
    assert f'- new.py [created] sha256={"c" * 64}\n' in out
    assert '- pytest -q -> ok=false exit=1' in out and 'FAILED test_x' in out
    assert 'b.py:2 [error] oops' in out
    assert 'sha256 mismatch' in out
    assert '<progress>' in out and 'Done part one' in out
    assert c.compact_events([]).count('<') == 2  # only the wrapper tags, no empty sections
    # fixes clear errors and diagnostics
    fixed = events + [
        {'id': 10, 'role': 'tool', 'data': {'tool': 'edit_file', 'ok': True, 'path': 'a.py', 'sha256': 'e' * 64}},
        {'id': 11, 'role': 'tool', 'data': {'tool': 'edit_file', 'ok': True, 'path': 'b.py', 'sha256': 'f' * 64}},
    ]
    out2 = c.compact_events(fixed)
    assert 'sha256 mismatch' not in out2 and 'b.py:2 [error] oops' not in out2
    assert f'- a.py [edited] sha256={"e" * 64}\n' in out2  # lines reset when the result carries no total_lines


def test_compaction_bounds_output_size(monkeypatch):
    from backend import compaction as c
    events = [{'id': i, 'role': 'tool', 'data': {'tool': 'read_file', 'ok': True, 'path': f'dir/file_{i}.py', 'sha256': f'{i:064x}'}} for i in range(500)]
    out = c.compact_events(events)
    assert len(out) <= c.MAX_COMPACTED_CHARS and out.count('\n- dir/') == 30  # most recent 30 files only
    assert 'file_499.py' in out and 'file_469.py' not in out
    monkeypatch.setattr(c, 'MAX_COMPACTED_CHARS', 600)
    small = c.compact_events(events)
    assert len(small) <= 600
    assert small.endswith('\n... [compacted summary truncated]\n</compacted_history>')


def test_select_events_with_compaction_split_and_pinning():
    from backend.compaction import select_events_with_compaction
    short = _long_history(2)
    plan = select_events_with_compaction(short)
    assert plan['compacted_count'] == 0 and plan['recent_events'] == short and plan['compacted_block'] == ''
    history = _long_history(12)
    plan = select_events_with_compaction(history)
    assert plan['compacted_count'] == len(history) - 8
    assert plan['recent_events'] == history[-8:]
    assert plan['project_instructions'] == 'Use tabs.'
    assert history[-1] in plan['recent_events']
    # latest user event is pinned into recent even when it falls in the older slice
    pinned = _long_history(12)
    pinned.insert(3, {'id': 99, 'role': 'user', 'data': {'prompt': 'Latest ask'}})
    pinned = [ev for ev in pinned if ev['data'].get('prompt') != 'Now finish up']
    plan = select_events_with_compaction(pinned)
    assert plan['recent_events'][0]['data']['prompt'] == 'Latest ask'
    # char threshold triggers on few events only when rendered length is large
    few = _long_history(4)
    assert select_events_with_compaction(few, rendered_length=29000)['compacted_count'] > 0
    assert select_events_with_compaction(few, rendered_length=100)['compacted_count'] == 0


def test_context_payload_short_session_not_compacted_long_session_compacted():
    short = _long_history(3)
    assert '<compacted_history' not in context_payload(short)
    history = _long_history(12)
    out = context_payload(history)
    assert '<compacted_history' in out
    assert '<goals>' in out and '<files_state>' in out and f'sha256={7:064x}' in out
    assert '<project_instructions>\nUse tabs.\n</project_instructions>' in out
    assert '<user_request>\nNow finish up\n</user_request>' in out
    # recent events render verbatim, and delta mode never compacts
    assert f'sha256="{11:064x}"' in out
    delta = context_payload(history, cursor=len(history) - 1, bootstrap=False)
    assert '<compacted_history' not in delta and 'Now finish up' in delta


def test_context_payload_compacts_on_char_threshold_and_stays_in_budget():
    big = 'x' * 11000
    history = [{'id': 1, 'role': 'user', 'data': {'prompt': 'Read all'}}]
    for i in range(6):
        history.append({'id': len(history) + 1, 'role': 'tool', 'data': {'tool': 'read_file', 'ok': True, 'path': f'f{i}.py', 'sha256': 'a' * 64, 'content': big}})
    history.append({'id': len(history) + 1, 'role': 'user', 'data': {'prompt': 'Summarize'}})
    out = context_payload(history)
    assert '<compacted_history' in out and len(out) < 80000
    assert 'Summarize' in out
    huge = [{'id': 1, 'role': 'user', 'data': {'prompt': 'Go'}}]
    for i in range(20):
        huge.append({'id': len(huge) + 1, 'role': 'tool', 'data': {'tool': 'run_command', 'ok': True, 'output': 'y' * 30000}})
    huge.append({'id': len(huge) + 1, 'role': 'user', 'data': {'prompt': 'Latest'}})
    out = context_payload(huge)
    assert '<compacted_history' in out and len(out) <= 80000 and '<user_request>\nLatest\n</user_request>' in out


def test_context_payload_unresolved_issue_cleared_when_fixed():
    history = _long_history(10)
    history.insert(2, {'id': 50, 'role': 'tool', 'data': {'tool': 'edit_file', 'ok': False, 'path': 'broken.py', 'error': 'old_text not found'}})
    assert 'old_text not found' in context_payload(history)
    history.insert(3, {'id': 51, 'role': 'tool', 'data': {'tool': 'edit_file', 'ok': True, 'path': 'broken.py', 'sha256': '9' * 64}})
    out = context_payload(history)
    assert 'old_text not found' not in out and 'broken.py [edited]' in out