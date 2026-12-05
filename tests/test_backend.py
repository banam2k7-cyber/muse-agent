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
