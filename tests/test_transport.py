import asyncio
import json
import uuid

import pytest
from fastapi.testclient import TestClient

from backend.app import create_app
from backend.config import Settings
from backend.protocol import parse_action
from backend.providers import context_payload

def start(workspace='fixture'):
    return {'type': 'start', 'protocol_version': 2, 'client_id': str(uuid.uuid4()),
            'submission_id': str(uuid.uuid4()), 'prompt': 'demo', 'workspace': workspace, 'provider': 'demo'}

def next_type(ws, kind):
    while True:
        event = ws.receive_json()
        if event['type'] == kind:
            return event

def result(ws, call, data=None):
    ws.send_json({'type': 'tool_result', 'id': call['id'], 'fingerprint': call['fingerprint'], 'result': data or {'ok': True}})

def test_disconnect_resume_duplicate_submission_and_result(tmp_path):
    settings = Settings(tmp_path)
    app = create_app(settings)
    with TestClient(app, headers={'Authorization': 'Bearer ' + settings.token}) as http:
        message = start()
        with http.websocket_connect('/ws/agent') as ws:
            ws.send_json(message)
            attached = next_type(ws, 'attached')
            call = next_type(ws, 'tool_call')
        with http.websocket_connect('/ws/agent') as ws:
            ws.send_json(message)  # Lost start ACK: same ID must yield same run.
            assert next_type(ws, 'attached')['run_id'] == attached['run_id']
            replay = next_type(ws, 'tool_call')
            assert replay['id'] == call['id']
            result(ws, call)
            next_type(ws, 'ack')
            result(ws, call)  # Lost result ACK: accept identical result again.
            while True:
                event = ws.receive_json()
                if event['type'] == 'tool_call' and event['id'] != call['id']:
                    result(ws, event)
                if event['type'] == 'done':
                    break
        assert app.state.db.conn.execute('SELECT count(*) FROM runs').fetchone()[0] == 1
        assert app.state.db.conn.execute('SELECT count(*) FROM tool_calls').fetchone()[0] == 3
        assert len([e for e in app.state.db.history(attached['session_id']) if e['role'] == 'tool']) == 3

def test_executor_lease_and_foreign_client_blocked(tmp_path):
    settings = Settings(tmp_path); app = create_app(settings)
    with TestClient(app, headers={'Authorization': 'Bearer ' + settings.token}) as http:
        message = start()
        with http.websocket_connect('/ws/agent') as one:
            one.send_json(message); attached = next_type(one, 'attached')
            for client_id in [message['client_id'], str(uuid.uuid4())]:
                with http.websocket_connect('/ws/agent') as two:
                    two.send_json({'type': 'resume', 'protocol_version': 2, 'run_id': attached['run_id'], 'client_id': client_id, 'workspace': message['workspace'], 'last_seq': 0})
                    error = next_type(two, 'error')
                    assert error['fatal']
            one.send_json({'type': 'cancel'}); next_type(one, 'done')

def test_backend_restart_never_replays_upstream_or_tool(tmp_path):
    settings = Settings(tmp_path); app = create_app(settings)
    db = app.state.db
    message = start()
    session = db.session('fixture', 'demo', 'demo')
    run_id = str(uuid.uuid4())
    db.conn.execute('INSERT INTO runs(id,client_id,submission_id,session_id,workspace,start_data,status,created_at) VALUES(?,?,?,?,?,?,?,?)',
                    (run_id, message['client_id'], message['submission_id'], session, 'fixture', json.dumps(message), 'executing_tool', 'now'))
    db.conn.commit(); db.close()
    fresh = create_app(settings)
    assert fresh.state.db.run(run_id)['status'] == 'needs_reconciliation'
    assert fresh.state.db.replay(run_id)[-1]['type'] == 'done'
    assert not fresh.state.manager.live.get(run_id)
    fresh.state.db.close()

@pytest.mark.parametrize('args', [
    {'path': '../outside', 'content': 'x', 'expected_sha256': None},
    {'path': 'x', 'content': 'x'},
    {'path': 'x', 'content': 123, 'expected_sha256': None},
    {'path': 'x', 'content': 'x', 'expected_sha256': None, 'extra': True},
])
def test_invalid_tool_arguments_execute_nothing(args):
    request_id = str(uuid.uuid4())
    with pytest.raises(ValueError):
        parse_action(json.dumps({'protocol_version': 2, 'request_id': request_id, 'type': 'tool', 'tool': 'write_file', 'args': args}), request_id)

def test_unicode_json_roundtrip_and_wrong_id():
    request_id = str(uuid.uuid4())
    content = 'console.log("tiếng Việt \\path");\n'
    data = {'protocol_version': 2, 'request_id': request_id, 'type': 'tool', 'tool': 'write_file', 'args': {'path': 'x.js', 'content': content, 'expected_sha256': None}}
    assert parse_action('```json\n' + json.dumps(data, ensure_ascii=False) + '\n```', request_id).args['content'] == content
    with pytest.raises(ValueError):
        parse_action(json.dumps(data), 'another-request')

def test_incremental_context_reduces_repeated_data():
    history = [{'role': 'user', 'data': {'prompt': 'task'}}]
    for _ in range(12):
        history += [{'role': 'assistant', 'data': {'type': 'tool', 'message': 'read'}}, {'role': 'tool', 'data': {'content': 'a'*6000, 'sha256': 'b'*64}}]
    old = len(json.dumps(history, ensure_ascii=False))
    new = len(context_payload(history, len(history)-1, False))
    assert new < old*.5
    full = context_payload(history)
    assert '<user_request>' in full and '<tool_result' in full and len(full) <= 80000
