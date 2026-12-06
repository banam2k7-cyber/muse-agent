"""Deterministic session-history compaction (zero LLM calls); mirrors extension/src/server/compaction.ts."""
import re

COMPACT_EVENT_THRESHOLD = 14
COMPACT_CHAR_THRESHOLD = 28000
KEEP_RECENT_EVENTS = 8
MAX_COMPACTED_CHARS = 8000
AUTO_COMPACT_TURNS = 16

_MAX_GOALS = 5
_MAX_FILES = 30
_MAX_COMMANDS = 10
_MAX_ISSUES = 8
_MAX_PROGRESS = 6
_TRUNCATED_NOTE = '\n... [compacted summary truncated]'
_FILE_TOOLS = ('read_file', 'write_file', 'edit_file')


def _clip(text, limit: int) -> str:
    value = re.sub(r'\s+', ' ', str(text if text is not None else '')).strip()
    return value if len(value) <= limit else value[:max(0, limit - 1)].rstrip() + '…'


def _data(event: dict) -> dict:
    data = event.get('data') if isinstance(event, dict) else None
    return data if isinstance(data, dict) else {}


def _touch(table: dict, key, value) -> None:
    """Insert/update keeping the most recently touched key last."""
    table.pop(key, None)
    table[key] = value


def _first_line(text) -> str:
    for line in str(text or '').splitlines():
        if line.strip():
            return line.strip()
    return ''


def _format_goals(events: list[dict]) -> list[str]:
    goals: list[str] = []
    for event in events:
        if event.get('role') != 'user':
            continue
        prompt = _data(event).get('prompt')
        if not isinstance(prompt, str):
            continue
        clipped = _clip(prompt, 240)
        if clipped and clipped not in goals:
            goals.append(clipped)
    if len(goals) > _MAX_GOALS:
        goals = [goals[0], *goals[-(_MAX_GOALS - 1):]]
    return [f'- {goal}' for goal in goals]


def compact_events(events: list[dict], total_events: int | None = None) -> str:
    """Summarize older events into a bounded <compacted_history> block."""
    files: dict[str, dict] = {}
    commands: list[dict] = []
    issues: list[dict] = []  # {'tool', 'path', 'kind': 'error'|'diag', 'text'}
    progress: list[str] = []
    pending: list[dict] = []  # preceding assistant tool calls: {'tool', 'args'}

    for event in events:
        role = event.get('role')
        data = _data(event)
        if role == 'user':
            pending = []
            continue
        if role == 'assistant':
            kind = data.get('type')
            if kind == 'tool':
                args = data.get('args') if isinstance(data.get('args'), dict) else {}
                pending = [{'tool': data.get('tool'), 'args': args}]
            elif kind == 'tools':
                pending = []
                for call in data.get('calls') or []:
                    if isinstance(call, dict):
                        args = call.get('args') if isinstance(call.get('args'), dict) else {}
                        pending.append({'tool': call.get('tool'), 'args': args})
            else:
                pending = []
            message = _clip(data.get('message'), 200)
            if message:
                if message in progress:
                    progress.remove(message)
                progress.append(message)
            continue
        if role != 'tool':
            continue

        tool = data.get('tool')
        ok = bool(data.get('ok'))
        call = None
        for i, candidate in enumerate(pending):
            if candidate['tool'] == tool:
                call = pending.pop(i)
                break
        call_args = call['args'] if call else {}
        raw_path = data.get('path') if data.get('path') else call_args.get('path')
        path = raw_path if isinstance(raw_path, str) and raw_path else None

        if tool == 'run_command':
            command = _clip(call_args.get('command') or 'run_command', 120)
            err = ''
            if not ok:
                err = _clip(data.get('error') or _first_line(data.get('output')) or ('timed out' if data.get('timed_out') else ''), 120)
            commands.append({'command': command, 'ok': ok, 'exit': data.get('exit_code'), 'error': err})

        if tool in _FILE_TOOLS and path:
            prev = files.get(path)
            state = dict(prev) if prev else {'status': 'read', 'sha256': None, 'total_lines': None}
            if ok:
                if tool == 'read_file':
                    state['status'] = 'read'
                else:
                    state['status'] = 'created' if (tool == 'write_file' and data.get('created')) else 'edited'
                state['sha256'] = data.get('sha256') or state['sha256']
                state['total_lines'] = data.get('total_lines')
                _touch(files, path, state)
            else:
                sha = data.get('sha256') or data.get('current_sha256')
                if sha:
                    state['sha256'] = sha
                    _touch(files, path, state)

        if ok:
            mutates = tool in ('write_file', 'edit_file')
            issues = [
                i for i in issues
                if not (i['kind'] == 'error' and i['tool'] == tool and i['path'] == path)
                and not (mutates and path and i['path'] == path)
            ]
            diags = data.get('diagnostics')
            if mutates and isinstance(diags, list):
                for diag in diags:
                    if not isinstance(diag, dict):
                        continue
                    dp = diag.get('path') or path or ''
                    line = '' if diag.get('line') is None else diag.get('line')
                    sev = diag.get('severity') or 'error'
                    msg = '' if diag.get('message') is None else diag.get('message')
                    text = f"{dp}:{line} [{sev}] {msg}"
                    issues.append({'tool': tool, 'path': path, 'kind': 'diag', 'text': _clip(text, 160)})
        else:
            issues = [i for i in issues if not (i['kind'] == 'error' and i['tool'] == tool and i['path'] == path)]
            reason = data.get('error')
            if not reason:
                reason = 'denied' if data.get('denied') else 'timed out' if data.get('timed_out') else 'cancelled' if data.get('cancelled') else 'failed'
            issues.append({'tool': tool, 'path': path, 'kind': 'error', 'text': _clip(f"{tool}{' ' + path if path else ''}: {reason}", 160)})

    sections: list[str] = []
    goals = _format_goals(events)
    if goals:
        sections.append('<goals>\n' + '\n'.join(goals) + '\n</goals>')
    if files:
        lines = []
        for path, state in list(files.items())[-_MAX_FILES:]:
            line = f"- {path} [{state['status']}]"
            if state.get('sha256'):
                line += f" sha256={state['sha256']}"
            if state.get('total_lines') is not None:
                line += f" lines={state['total_lines']}"
            lines.append(line)
        sections.append('<files_state>\n' + '\n'.join(lines) + '\n</files_state>')
    if commands:
        lines = []
        for entry in commands[-_MAX_COMMANDS:]:
            line = f"- {entry['command']} -> ok={'true' if entry['ok'] else 'false'}"
            if entry['exit'] is not None:
                line += f" exit={entry['exit']}"
            if not entry['ok'] and entry['error']:
                line += f" | {entry['error']}"
            lines.append(line)
        sections.append('<commands>\n' + '\n'.join(lines) + '\n</commands>')
    if issues:
        latest = [i['text'] for i in issues[-_MAX_ISSUES:]]
        sections.append('<unresolved_issues>\n' + '\n'.join(f'- {item}' for item in latest) + '\n</unresolved_issues>')
    if progress:
        sections.append('<progress>\n' + '\n'.join(f'- {item}' for item in progress[-_MAX_PROGRESS:]) + '\n</progress>')

    total = total_events if total_events is not None else len(events)
    header = f'<compacted_history compacted_events="{len(events)}" total_events="{total}">\n'
    footer = '\n</compacted_history>'
    body = '\n'.join(sections)
    if len(header) + len(body) + len(footer) > MAX_COMPACTED_CHARS:
        room = MAX_COMPACTED_CHARS - len(header) - len(footer) - len(_TRUNCATED_NOTE)
        body = body[:max(0, room)].rstrip() + _TRUNCATED_NOTE
    return header + body + footer


def select_events_with_compaction(
    history: list[dict],
    *,
    event_threshold: int = COMPACT_EVENT_THRESHOLD,
    char_threshold: int = COMPACT_CHAR_THRESHOLD,
    keep_recent: int = KEEP_RECENT_EVENTS,
    rendered_length: int | None = None,
) -> dict:
    """Split history into a compacted summary of older events plus verbatim recent events."""
    uncompacted = {'compacted_block': '', 'recent_events': list(history), 'project_instructions': None, 'compacted_count': 0}
    needs = len(history) > event_threshold or (
        rendered_length is not None and rendered_length > char_threshold and len(history) > min(keep_recent, 6)
    )
    if not needs:
        return uncompacted
    split_idx = max(1, len(history) - keep_recent)
    older = list(history[:split_idx])
    recent = list(history[split_idx:])

    latest_user = next((ev for ev in reversed(history) if ev.get('role') == 'user'), None)
    if latest_user is not None and not any(ev is latest_user for ev in recent):
        recent = [latest_user, *recent]

    def _instructions_of(ev: dict) -> str | None:
        if ev.get('role') != 'user':
            return None
        instr = _data(ev).get('project_instructions')
        return instr.strip() if isinstance(instr, str) and instr.strip() else None

    project_instructions = None
    if not any(_instructions_of(ev) for ev in recent):
        for ev in reversed(older):
            instr = _instructions_of(ev)
            if instr:
                project_instructions = instr
                break
    return {
        'compacted_block': compact_events(older, len(history)),
        'recent_events': recent,
        'project_instructions': project_instructions,
        'compacted_count': len(older),
    }
