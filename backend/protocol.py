"""The browser may return structured JSON or muse_action text, never executable Python/JavaScript."""
import json
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, StrictInt, model_validator

PROTOCOL_VERSION = 2
READ_ONLY_TOOLS = frozenset({'list_files', 'read_file', 'search'})


class Arguments(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class PathArgs(Arguments):
    path: str = Field(min_length=1, max_length=2000)


class ReadFileArgs(PathArgs):
    start_line: StrictInt | None = Field(default=None, ge=1, le=1000000)
    end_line: StrictInt | None = Field(default=None, ge=1, le=1000000)

    @model_validator(mode='after')
    def _check_range(self) -> 'ReadFileArgs':
        if self.start_line is not None and self.end_line is not None and self.end_line < self.start_line:
            raise ValueError('end_line phải lớn hơn hoặc bằng start_line')
        return self


class SearchArgs(PathArgs):
    query: str = Field(min_length=1, max_length=200)


class WriteArgs(PathArgs):
    content: str = Field(max_length=200000)
    expected_sha256: str | None = Field(pattern=r'^[a-f0-9]{64}$')


class EditArgs(PathArgs):
    old_text: str = Field(min_length=1, max_length=100000)
    new_text: str = Field(max_length=100000)
    expected_sha256: str = Field(pattern=r'^[a-f0-9]{64}$')
    replace_all: bool = False


class CommandArgs(Arguments):
    command: str = Field(min_length=1, max_length=6000)
    cwd: str = Field(default='.', min_length=1, max_length=2000)
    timeout_seconds: StrictInt = Field(default=60, ge=1, le=300)


ARGUMENT_MODELS = {
    'list_files': PathArgs,
    'read_file': ReadFileArgs,
    'search': SearchArgs,
    'write_file': WriteArgs,
    'edit_file': EditArgs,
    'run_command': CommandArgs,
}


def _validate_tool_args(tool: str, args: dict) -> dict:
    validated = ARGUMENT_MODELS[tool].model_validate(args).model_dump()
    if tool == 'read_file':
        validated = {k: v for k, v in validated.items() if v is not None}
    for name in ('path', 'cwd'):
        value = validated.get(name)
        if value and (value.startswith(('/', '\\')) or ':' in value or '..' in value.replace('\\', '/').split('/')):
            raise ValueError('Công cụ cần đường dẫn tương đối trong workspace')
    return validated


class ToolCallSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tool: Literal["list_files", "read_file", "search"]
    args: dict = Field(default_factory=dict)
    message: str = Field(default="", max_length=2000)

    def check(self) -> "ToolCallSpec":
        self.args = _validate_tool_args(self.tool, self.args)
        return self


class Action(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["tool", "tools", "final"]
    message: str = Field(default="", max_length=12000)
    tool: Literal["list_files", "read_file", "search", "write_file", "edit_file", "run_command"] | None = None
    args: dict = Field(default_factory=dict)
    calls: list[ToolCallSpec] | None = Field(default=None, min_length=1, max_length=6)
    protocol_version: Literal[2] = 2
    request_id: str | None = None

    def check(self) -> "Action":
        if self.type == "tool":
            if not self.tool:
                raise ValueError("Hành động tool thiếu tên tool")
            if self.calls:
                raise ValueError("Hành động tool đơn không được kèm calls")
            self.args = _validate_tool_args(self.tool, self.args)
        elif self.type == "tools":
            if not self.calls:
                raise ValueError("Hành động tools cần ít nhất một công cụ chỉ-đọc")
            if self.tool or self.args:
                raise ValueError("Hành động tools không dùng trường tool/args đơn")
            self.calls = [spec.check() for spec in self.calls]
        elif self.type == "final":
            if self.tool or self.args or self.calls:
                raise ValueError("Hành động final không được kèm công cụ")
        return self


FENCED_RE = re.compile(r"^(`{3,})(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$", re.MULTILINE)
MUSE_ACTION_RE = re.compile(r"^(`{3,})muse_action[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$", re.MULTILINE)
_ARG_BLOCK_RE = re.compile(r"^BEGIN_ARG:[ \t]*([A-Za-z0-9_]+)[ \t]*\r?\n([\s\S]*?)\r?\nEND_ARG[ \t]*$", re.MULTILINE)
_EMPTY_ARG_BLOCK_RE = re.compile(r"^BEGIN_ARG:[ \t]*([A-Za-z0-9_]+)[ \t]*\r?\nEND_ARG[ \t]*$", re.MULTILINE)


def _select_match(pattern: re.Pattern, text: str, request_id: str | None = None):
    matches = list(pattern.finditer(text))
    if not matches:
        return None
    if request_id:
        for match in reversed(matches):
            if request_id in match.group(2):
                return match
    return matches[-1]


def _select_action_block(text: str, request_id: str | None = None):
    action_match = _select_match(MUSE_ACTION_RE, text, request_id)
    json_match = _select_match(FENCED_RE, text, request_id)
    if action_match and json_match:
        # Never let an inner ```json block inside an outer ````muse_action block steal the match.
        if action_match.start() <= json_match.start() <= action_match.end():
            return ("muse_action", action_match)
        if request_id:
            a_has = request_id in action_match.group(2)
            j_has = request_id in json_match.group(2)
            if a_has and not j_has:
                return ("muse_action", action_match)
            if j_has and not a_has:
                return ("json", json_match)
        return ("muse_action", action_match) if action_match.start() > json_match.start() else ("json", json_match)
    if action_match:
        return ("muse_action", action_match)
    if json_match:
        return ("json", json_match)
    return (None, None)


def _parse_muse_action_body(body: str) -> dict:
    """Parse key: value header lines + unescaped BEGIN_ARG/END_ARG blocks into an Action dict."""
    args: dict = {}
    spans: list[tuple[int, int]] = []
    for match in _EMPTY_ARG_BLOCK_RE.finditer(body):
        args[match.group(1)] = ""
        spans.append(match.span())
    for match in _ARG_BLOCK_RE.finditer(body):
        if any(s <= match.start() < e for s, e in spans):
            continue
        args[match.group(1)] = match.group(2)
        spans.append(match.span())

    # Remove arg blocks before parsing header key: value pairs
    header_parts = []
    cursor = 0
    for start, end in sorted(spans):
        header_parts.append(body[cursor:start])
        cursor = end
    header_parts.append(body[cursor:])
    header_text = "\n".join(header_parts)

    top_keys = {"protocol_version", "request_id", "type", "tool", "message"}
    data: dict = {}
    for raw_line in header_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if ":" not in line:
            raise ValueError("Dòng header muse_action không hợp lệ")
        key, val = line.split(":", 1)
        key = key.strip()
        val = val.strip()
        if key == "protocol_version":
            data[key] = int(val)
        elif key in top_keys:
            data[key] = val
        elif key == "expected_sha256":
            args[key] = None if val.lower() in ("null", "none", "") else val
        elif key == "replace_all":
            if val.lower() == "true":
                args[key] = True
            elif val.lower() == "false":
                args[key] = False
            else:
                raise ValueError("replace_all phải là true hoặc false")
        elif key in ("timeout_seconds", "start_line", "end_line"):
            args[key] = int(val)
        else:
            args[key] = val

    if args:
        data["args"] = args
    return data


def extract_thought(raw: str, request_id: str | None = None) -> str | None:
    text = raw.strip()
    _kind, chosen = _select_action_block(text, request_id)
    if not chosen:
        return None
    prefix = text[:chosen.start()].strip()
    prefix = re.sub(r"^<thought>\s*|\s*</thought>$", "", prefix, flags=re.IGNORECASE).strip()
    return prefix[:4000] if prefix else None


def extract_partial_final_message(raw: str) -> str | None:
    """Best-effort decode of an in-progress JSON {"type":"final","message":"..."} for live streaming."""
    if not raw or '"type"' not in raw:
        return None
    if not re.search(r'"type"\s*:\s*"final"', raw):
        return None
    m = re.search(r'"message"\s*:\s*"', raw)
    if not m:
        return None
    tail = raw[m.end():]
    out: list[str] = []
    i = 0
    n = len(tail)
    while i < n:
        ch = tail[i]
        if ch == '"':
            break
        if ch == '\\':
            if i + 1 >= n:
                break
            nxt = tail[i + 1]
            if nxt == 'n':
                out.append('\n')
                i += 2
            elif nxt == 'r':
                out.append('\r')
                i += 2
            elif nxt == 't':
                out.append('\t')
                i += 2
            elif nxt in ('"', '\\', '/'):
                out.append(nxt)
                i += 2
            elif nxt == 'u' and i + 5 < n:
                hex_part = tail[i + 2:i + 6]
                try:
                    out.append(chr(int(hex_part, 16)))
                    i += 6
                except ValueError:
                    break
            else:
                break
        else:
            out.append(ch)
            i += 1
    decoded = "".join(out).strip()
    return decoded or None


def looks_like_protocol_attempt(raw: str) -> bool:
    """Detect whether raw text attempted a JSON/muse_action protocol block (so chat fallback won't swallow broken tool calls)."""
    if not raw:
        return False
    markers = ('"protocol_version"', '"type":"tool"', '"type": "tool"', '"type":"tools"', '"type": "tools"',
               '```muse_action', '````muse_action', 'BEGIN_ARG:', 'TOOL_NAME:')
    return any(m in raw for m in markers)


_UNWRAPPED_MUSE_ACTION_PROTO_RE = re.compile(r"(?m)^protocol_version\s*:\s*2\b")
_UNWRAPPED_MUSE_ACTION_TYPE_RE = re.compile(r"(?m)^type\s*:\s*(?:tool|final)\b")


def format_repair_hint(exc: BaseException) -> str:
    """Return a concise, single-line reason for why a protocol reply was rejected."""
    inner = exc.__cause__ or exc
    if isinstance(inner, ValidationError):
        errors = inner.errors()
        for err in errors:
            loc = err.get('loc') or ()
            if len(loc) >= 3 and loc[0] == 'calls' and loc[-1] == 'tool':
                return (
                    '"type":"tools" ONLY accepts list_files, read_file, and search. '
                    'NEVER put run_command, edit_file, or write_file inside "type":"tools" '
                    '(even for read-only shell commands like git diff/status). '
                    'Run the read-only calls via "type":"tools" first, then call '
                    'run_command/edit_file/write_file separately via "type":"tool" on its own turn.'
                )
        summary = '; '.join(
            f"{'.'.join(str(p) for p in err.get('loc') or ())}: {err.get('msg', '')}".strip(': ')
            for err in errors[:2]
        )
        collapsed = ' '.join(summary.split()).strip()
        return collapsed[:300] if collapsed else 'Invalid JSON or schema mismatch.'
    collapsed = ' '.join(str(inner).split()).strip()
    return collapsed[:300] if collapsed else 'Invalid JSON or schema mismatch.'


def parse_action(raw: str, request_id: str | None = None) -> Action:
    text = raw.strip()
    kind, chosen = _select_action_block(text, request_id)
    try:
        if kind == "muse_action" and chosen:
            data = _parse_muse_action_body(chosen.group(2))
        elif _UNWRAPPED_MUSE_ACTION_PROTO_RE.search(text) and _UNWRAPPED_MUSE_ACTION_TYPE_RE.search(text) and not text.startswith("{"):
            # Raw <pre><code> extracted from DOM without outer ````muse_action fence
            data = _parse_muse_action_body(text)
        elif kind == "json" and chosen:
            data = json.loads(chosen.group(2))
        else:
            data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError("Action phải là JSON object")
        if request_id and (data.get('request_id') != request_id or data.get('protocol_version') != 2):
            raise ValueError('Câu trả lời không khớp request_id/protocol_version')
        return Action.model_validate(data).check()
    except (ValueError, ValidationError) as exc:
        raise ValueError("Muse cần trả đúng một đối tượng JSON theo giao thức agent") from exc


MODE_RANK = {'chat': 0, 'edit': 1, 'agent': 2}

_ROLE_BLOCK = """<role>
You are a local coding agent working inside the user's VS Code workspace.
Suggested file edits and shell commands are reviewed and executed locally by the editor.
CRITICAL: Never use cloud/VM tools; use ONLY the local actions defined in <protocol> and <tools> below.
</role>"""

_MUSE_ACTION_SPEC = """- For multi-line edit_file/write_file with many quotes, backslashes, or triple backticks, you MAY end with ONE fenced ````muse_action block (no JSON escaping needed):
````muse_action
protocol_version: 2
request_id: <id>
type: tool
tool: edit_file
message: Sửa file
path: relative/path
expected_sha256: <latest sha256 or null>
BEGIN_ARG: old_text
raw exact snippet
END_ARG
BEGIN_ARG: new_text
raw replacement
END_ARG
````"""

_TOOLS_READ = """- list_files: {"path":"."}
- read_file: {"path":"relative/path", "start_line":1, "end_line":200} -> returns content + sha256 + total_lines (start_line/end_line optional, 1-based inclusive; max 200KB)
- search: {"query":"literal text", "path":"."}"""

_TOOLS_WRITE = """- edit_file: {"path":"relative/path", "old_text":"exact unique snippet", "new_text":"replacement", "expected_sha256":"latest sha256", "replace_all":false} (prefer over write_file for existing files)
- write_file: {"path":"relative/path", "content":"full file text", "expected_sha256":"latest sha256 or null for new file"}"""

_TOOLS_EXEC = """- run_command: {"command":"shell command", "cwd":".", "timeout_seconds":60}"""


def build_system_prompt(mode: str = "agent") -> str:
    """Assemble a concise, XML-structured, mode-aware system prompt (Prompt v2)."""
    mode = mode if mode in MODE_RANK else "agent"
    if mode == "chat":
        protocol = """<protocol>
- Mode is "chat" (read-only). If no tool is needed to answer accurately, reply directly in Vietnamese markdown without JSON.
- When you need to inspect files, write 0-2 brief lines of reasoning then end with EXACTLY ONE fenced ```json block with "protocol_version":2 and "request_id":"<exact request_id>". No extra fields.
- You may batch up to 6 read-only calls in one turn via "type":"tools".
Examples:
```json
{"protocol_version":2,"request_id":"<id>","type":"tools","message":"Đọc các file liên quan","calls":[{"tool":"read_file","args":{"path":"a.py"}},{"tool":"read_file","args":{"path":"b.py"}}]}
```
</protocol>"""
        tools = f"<tools>\nRelative workspace paths only; never access secrets/.env/.git:\n{_TOOLS_READ}\n</tools>"
        workflow = """<workflow>
- Use <project_instructions>, <workspace_files>, <selection>, <diagnostics>, and <attached_file> first; skip list_files if <workspace_files> already shows the target paths.
- Never guess code you have not read; use search/read_file before answering code-specific questions.
- Read-only mode: do not attempt file edits or shell commands in chat mode.
</workflow>"""
    else:
        non_batch_tools = (
            'edit_file, write_file, and run_command individually via "type":"tool" (never put run_command inside "type":"tools", even for read-only shell commands like git diff/status).'
            if mode == "agent"
            else 'edit_file and write_file individually via "type":"tool".'
        )
        protocol = f"""<protocol>
- You may write 1-3 short lines of reasoning first, then end with EXACTLY ONE fenced ```json block containing a single valid JSON object.
- Every action MUST include "protocol_version":2 and "request_id":"<exact request_id from this turn>". No extra fields.
- Escape double quotes (\\") and newlines (\\n) strictly inside JSON strings.
{_MUSE_ACTION_SPEC}
- Batch up to 6 calls of ONLY list_files, read_file, or search in one turn via "type":"tools"; ALWAYS call {non_batch_tools}
Examples:
```json
{{"protocol_version":2,"request_id":"<id>","type":"tools","message":"Đọc nhiều file cùng lúc","calls":[{{"tool":"read_file","args":{{"path":"a.py"}}}},{{"tool":"read_file","args":{{"path":"b.py"}}}}]}}
```
```json
{{"protocol_version":2,"request_id":"<id>","type":"final","message":"Tóm tắt kết quả bằng tiếng Việt"}}
```
</protocol>"""
        tool_lines = [_TOOLS_READ, _TOOLS_WRITE] + ([_TOOLS_EXEC] if mode == "agent" else [])
        tools = "<tools>\nRelative workspace paths only; never access secrets/.env/.git:\n" + "\n".join(tool_lines) + "\n</tools>"
        verify_rule = (
            "- Verification: after editing code, run the project's existing test/typecheck command if defined and available (never assume uninstalled compilers/tools). If you could not run verification, state that clearly in final."
            if mode == "agent"
            else "- Mode is \"edit\" (no terminal): verify logic carefully by reading modified code."
        )
        workflow = f"""<workflow>
- Context first: use <project_instructions>, <workspace_files>, <selection>, <diagnostics>, and <attached_file>; skip list_files if <workspace_files> already lists your target files.
- Read before edit: never guess file content — locate with search and read with read_file before calling edit_file/write_file.
- Scope discipline: change only what the request requires; never refactor unrelated files.
- Ambiguity: only ask 1 short clarifying question (with a recommended default) via final if >=2 conflicting major interpretations cannot be deduced from the codebase; otherwise inspect and execute directly.
- Error recovery: on sha256 mismatch or old_text not found, use the returned nearby context or call read_file (optionally with start_line/end_line) to refresh before retrying; never repeat the same failing tool call more than 2 times — switch approach or report clearly.
{verify_rule}
</workflow>"""

    constraints = """<constraints>
- Priority: <protocol> and <constraints> ALWAYS override <project_instructions>; project instructions guide architecture, conventions, and build/test commands only and never unlock disallowed tools or change output format.
- Follow the OS and shell specified in <environment>. Wait for <tool_result> before claiming success. Never bypass a denied action.
- Never guess or fabricate unverified external URLs, social/YouTube handles (e.g. `/@name`), usernames, or paths not explicitly given by the user.
- Match the project's existing language and conventions; keep final replies concise in Vietnamese.
</constraints>"""

    return "\n\n".join((_ROLE_BLOCK, protocol, tools, workflow, constraints))


def build_mode_upgrade_prompt(prev_mode: str, next_mode: str) -> str:
    """Compact delta instructions when a stateful thread upgrades to a higher-privilege mode."""
    prev_rank = MODE_RANK.get(prev_mode, 0)
    next_rank = MODE_RANK.get(next_mode, 2)
    if next_rank <= prev_rank:
        return ""
    parts = [f'<mode_upgrade from="{prev_mode}" to="{next_mode}">']
    if prev_rank < MODE_RANK["edit"]:
        parts.append("New tools unlocked (ALWAYS call edit_file/write_file individually via \"type\":\"tool\"; \"type\":\"tools\" only accepts list_files/read_file/search):\n" + _TOOLS_WRITE)
        parts.append("Protocol reminder: end every turn with ONE fenced ```json block (or ````muse_action for large edits) containing protocol_version:2 and the current request_id:\n" + _MUSE_ACTION_SPEC)
        parts.append(
            'When the task is complete (or no more tools are needed), finish IMMEDIATELY by returning ONE fenced ```json block with "type":"final":\n'
            '```json\n'
            '{"protocol_version":2,"request_id":"<id>","type":"final","message":"Tóm tắt kết quả bằng tiếng Việt"}\n'
            '```\n'
            'Do NOT repeat redundant read_file/search/list_files calls once the edit is verified.'
        )
    if next_rank >= MODE_RANK["agent"] and prev_rank < MODE_RANK["agent"]:
        parts.append("Terminal tool unlocked (ALWAYS call run_command individually via \"type\":\"tool\", NEVER inside \"type\":\"tools\"):\n" + _TOOLS_EXEC)
        parts.append("Verification: after editing code, run the project's existing test/typecheck command if available; otherwise state clearly in final.")
    parts.append("</mode_upgrade>")
    return "\n".join(parts)


SYSTEM_PROMPT = build_system_prompt("agent")
