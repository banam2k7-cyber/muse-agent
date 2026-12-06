export const PROTOCOL_VERSION = 2;
export const READ_ONLY_TOOLS = new Set(['list_files', 'read_file', 'search'] as const);
export const ALL_TOOLS = new Set(['list_files', 'read_file', 'search', 'write_file', 'edit_file', 'run_command'] as const);
export const MODE_RANK: Record<string, number> = { chat: 0, edit: 1, agent: 2 };

export interface ToolCallSpec {
  tool: 'list_files' | 'read_file' | 'search';
  args: Record<string, unknown>;
  message: string;
}

export interface Action {
  type: 'tool' | 'tools' | 'final';
  message: string;
  tool: 'list_files' | 'read_file' | 'search' | 'write_file' | 'edit_file' | 'run_command' | null;
  args: Record<string, unknown>;
  calls: ToolCallSpec[] | null;
  protocol_version: 2;
  request_id: string | null;
}

const SHA256_RE = /^[a-f0-9]{64}$/;

function ensurePlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} phải là object`);
  }
  return value as Record<string, unknown>;
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`${label} chứa trường không hợp lệ: ${key}`);
    }
  }
}

function assertRelativePath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2000) {
    throw new Error(`${field} không hợp lệ`);
  }
  if (value.startsWith('/') || value.startsWith('\\') || value.includes(':') || value.replace(/\\/g, '/').split('/').includes('..')) {
    throw new Error('Công cụ cần đường dẫn tương đối trong workspace');
  }
  return value;
}

export function validateToolArgs(tool: string, rawArgs: unknown): Record<string, unknown> {
  const args = ensurePlainObject(rawArgs ?? {}, 'args');
  switch (tool) {
    case 'list_files': {
      checkAllowedKeys(args, ['path'], tool);
      return { path: assertRelativePath(args.path, 'path') };
    }
    case 'read_file': {
      checkAllowedKeys(args, ['path', 'start_line', 'end_line'], tool);
      const result: Record<string, unknown> = { path: assertRelativePath(args.path, 'path') };
      for (const key of ['start_line', 'end_line'] as const) {
        const v = args[key];
        if (v === undefined) continue;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1000000) {
          throw new Error(`${key} phải là số nguyên 1–1000000`);
        }
        result[key] = v;
      }
      if (result.start_line !== undefined && result.end_line !== undefined
          && (result.end_line as number) < (result.start_line as number)) {
        throw new Error('end_line phải lớn hơn hoặc bằng start_line');
      }
      return result;
    }
    case 'search': {
      checkAllowedKeys(args, ['path', 'query'], tool);
      const pathVal = assertRelativePath(args.path, 'path');
      if (typeof args.query !== 'string' || args.query.length < 1 || args.query.length > 200) {
        throw new Error('query không hợp lệ');
      }
      return { path: pathVal, query: args.query };
    }
    case 'write_file': {
      checkAllowedKeys(args, ['path', 'content', 'expected_sha256'], tool);
      const pathVal = assertRelativePath(args.path, 'path');
      if (typeof args.content !== 'string' || args.content.length > 200000) {
        throw new Error('content không hợp lệ');
      }
      if (!Object.hasOwn(args, 'expected_sha256') || !(args.expected_sha256 === null || (typeof args.expected_sha256 === 'string' && SHA256_RE.test(args.expected_sha256)))) {
        throw new Error('expected_sha256 không hợp lệ');
      }
      return { path: pathVal, content: args.content, expected_sha256: args.expected_sha256 };
    }
    case 'edit_file': {
      checkAllowedKeys(args, ['path', 'old_text', 'new_text', 'expected_sha256', 'replace_all'], tool);
      const pathVal = assertRelativePath(args.path, 'path');
      if (typeof args.old_text !== 'string' || args.old_text.length < 1 || args.old_text.length > 100000) {
        throw new Error('old_text không hợp lệ');
      }
      if (typeof args.new_text !== 'string' || args.new_text.length > 100000) {
        throw new Error('new_text không hợp lệ');
      }
      if (typeof args.expected_sha256 !== 'string' || !SHA256_RE.test(args.expected_sha256)) {
        throw new Error('expected_sha256 không hợp lệ');
      }
      const replaceAll = args.replace_all === undefined ? false : args.replace_all;
      if (typeof replaceAll !== 'boolean') throw new Error('replace_all phải là boolean');
      return { path: pathVal, old_text: args.old_text, new_text: args.new_text, expected_sha256: args.expected_sha256, replace_all: replaceAll };
    }
    case 'run_command': {
      checkAllowedKeys(args, ['command', 'cwd', 'timeout_seconds'], tool);
      if (typeof args.command !== 'string' || args.command.length < 1 || args.command.length > 6000) {
        throw new Error('command không hợp lệ');
      }
      const cwd = args.cwd === undefined ? '.' : assertRelativePath(args.cwd, 'cwd');
      const timeout = args.timeout_seconds === undefined ? 60 : args.timeout_seconds;
      if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 300) {
        throw new Error('timeout_seconds phải là số nguyên 1–300');
      }
      return { command: args.command, cwd, timeout_seconds: timeout };
    }
    default:
      throw new Error(`Công cụ không hợp lệ: ${tool}`);
  }
}

export function validateAction(raw: unknown): Action {
  const obj = ensurePlainObject(raw, 'Action');
  checkAllowedKeys(obj, ['type', 'message', 'tool', 'args', 'calls', 'protocol_version', 'request_id'], 'Action');
  const type = obj.type;
  if (type !== 'tool' && type !== 'tools' && type !== 'final') {
    throw new Error('Action.type không hợp lệ');
  }
  const message = obj.message === undefined ? '' : obj.message;
  if (typeof message !== 'string' || message.length > 12000) {
    throw new Error('Action.message không hợp lệ');
  }
  const protocolVersion = obj.protocol_version === undefined ? 2 : obj.protocol_version;
  if (protocolVersion !== 2) {
    throw new Error('Action.protocol_version phải là 2');
  }
  const requestId = obj.request_id === undefined ? null : obj.request_id;
  if (requestId !== null && typeof requestId !== 'string') {
    throw new Error('Action.request_id phải là chuỗi hoặc null');
  }
  const tool = (obj.tool === undefined ? null : obj.tool) as Action['tool'];
  const rawArgs = obj.args === undefined ? {} : obj.args;
  const rawCalls = obj.calls === undefined ? null : obj.calls;

  if (type === 'tool') {
    if (!tool || typeof tool !== 'string' || !ALL_TOOLS.has(tool)) {
      throw new Error('Hành động tool thiếu tên tool');
    }
    if (rawCalls && (!Array.isArray(rawCalls) || rawCalls.length > 0)) {
      throw new Error('Hành động tool đơn không được kèm calls');
    }
    return {
      type,
      message,
      tool,
      args: validateToolArgs(tool, rawArgs),
      calls: null,
      protocol_version: 2,
      request_id: requestId,
    };
  }
  if (type === 'tools') {
    if (!Array.isArray(rawCalls) || rawCalls.length < 1 || rawCalls.length > 6) {
      throw new Error('Hành động tools cần ít nhất một công cụ chỉ-đọc');
    }
    if (tool || (rawArgs && typeof rawArgs === 'object' && Object.keys(rawArgs as Record<string, unknown>).length > 0)) {
      throw new Error('Hành động tools không dùng trường tool/args đơn');
    }
    const calls: ToolCallSpec[] = rawCalls.map(item => {
      const spec = ensurePlainObject(item, 'ToolCallSpec');
      checkAllowedKeys(spec, ['tool', 'args', 'message'], 'ToolCallSpec');
      if (typeof spec.tool !== 'string' || !READ_ONLY_TOOLS.has(spec.tool as 'list_files' | 'read_file' | 'search')) {
        throw new Error(`ToolCallSpec.tool chỉ hỗ trợ công cụ chỉ-đọc (list_files, read_file, search), không hỗ trợ "${String(spec.tool)}"`);
      }
      const specMsg = spec.message === undefined ? '' : spec.message;
      if (typeof specMsg !== 'string' || specMsg.length > 2000) {
        throw new Error('ToolCallSpec.message không hợp lệ');
      }
      return {
        tool: spec.tool as ToolCallSpec['tool'],
        args: validateToolArgs(spec.tool, spec.args ?? {}),
        message: specMsg,
      };
    });
    return {
      type,
      message,
      tool: null,
      args: {},
      calls,
      protocol_version: 2,
      request_id: requestId,
    };
  }
  // final
  if (tool || (rawArgs && typeof rawArgs === 'object' && Object.keys(rawArgs as Record<string, unknown>).length > 0) || rawCalls) {
    throw new Error('Hành động final không được kèm công cụ');
  }
  return {
    type,
    message,
    tool: null,
    args: {},
    calls: null,
    protocol_version: 2,
    request_id: requestId,
  };
}

const FENCED_RE = /^(`{3,})(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/gm;
const MUSE_ACTION_RE = /^(`{3,})muse_action[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/gm;
const ARG_BLOCK_RE = /^BEGIN_ARG:[ \t]*([A-Za-z0-9_]+)[ \t]*\r?\n([\s\S]*?)\r?\nEND_ARG[ \t]*$/gm;
const EMPTY_ARG_BLOCK_RE = /^BEGIN_ARG:[ \t]*([A-Za-z0-9_]+)[ \t]*\r?\nEND_ARG[ \t]*$/gm;
const UNWRAPPED_PROTO_RE = /^protocol_version\s*:\s*2\b/m;
const UNWRAPPED_TYPE_RE = /^type\s*:\s*(?:tool|final)\b/m;

function selectMatch(regex: RegExp, text: string, requestId?: string | null): RegExpExecArray | null {
  regex.lastIndex = 0;
  const matches: RegExpExecArray[] = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    matches.push(m);
  }
  if (!matches.length) return null;
  if (requestId) {
    for (let i = matches.length - 1; i >= 0; i--) {
      if (matches[i][2].includes(requestId)) return matches[i];
    }
  }
  return matches[matches.length - 1];
}

function selectActionBlock(text: string, requestId?: string | null): ['muse_action' | 'json' | null, RegExpExecArray | null] {
  const actionMatch = selectMatch(MUSE_ACTION_RE, text, requestId);
  const jsonMatch = selectMatch(FENCED_RE, text, requestId);
  if (actionMatch && jsonMatch) {
    const actionEnd = actionMatch.index + actionMatch[0].length;
    if (actionMatch.index <= jsonMatch.index && jsonMatch.index <= actionEnd) {
      return ['muse_action', actionMatch];
    }
    if (requestId) {
      const aHas = actionMatch[2].includes(requestId);
      const jHas = jsonMatch[2].includes(requestId);
      if (aHas && !jHas) return ['muse_action', actionMatch];
      if (jHas && !aHas) return ['json', jsonMatch];
    }
    return actionMatch.index > jsonMatch.index ? ['muse_action', actionMatch] : ['json', jsonMatch];
  }
  if (actionMatch) return ['muse_action', actionMatch];
  if (jsonMatch) return ['json', jsonMatch];
  return [null, null];
}

function parseMuseActionBody(body: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const spans: Array<[number, number]> = [];
  EMPTY_ARG_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EMPTY_ARG_BLOCK_RE.exec(body)) !== null) {
    args[m[1]] = '';
    spans.push([m.index, m.index + m[0].length]);
  }
  ARG_BLOCK_RE.lastIndex = 0;
  while ((m = ARG_BLOCK_RE.exec(body)) !== null) {
    const start = m.index;
    if (spans.some(([s, e]) => s <= start && start < e)) continue;
    args[m[1]] = m[2];
    spans.push([start, start + m[0].length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const headerParts: string[] = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    headerParts.push(body.slice(cursor, start));
    cursor = end;
  }
  headerParts.push(body.slice(cursor));
  const headerText = headerParts.join('\n');

  const topKeys = new Set(['protocol_version', 'request_id', 'type', 'tool', 'message']);
  const data: Record<string, unknown> = {};
  for (const rawLine of headerText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) throw new Error('Dòng header muse_action không hợp lệ');
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (key === 'protocol_version') {
      if (!/^\d+$/.test(val)) throw new Error('protocol_version không hợp lệ');
      data[key] = Number(val);
    } else if (topKeys.has(key)) {
      data[key] = val;
    } else if (key === 'expected_sha256') {
      args[key] = ['null', 'none', ''].includes(val.toLowerCase()) ? null : val;
    } else if (key === 'replace_all') {
      if (val.toLowerCase() === 'true') args[key] = true;
      else if (val.toLowerCase() === 'false') args[key] = false;
      else throw new Error('replace_all phải là true hoặc false');
    } else if (key === 'start_line' || key === 'end_line') {
      if (!/^-?\d+$/.test(val)) throw new Error(`${key} phải là số nguyên`);
      args[key] = Number(val);
    } else if (key === 'timeout_seconds') {
      if (!/^-?\d+$/.test(val)) throw new Error('timeout_seconds phải là số nguyên');
      args[key] = Number(val);
    } else {
      args[key] = val;
    }
  }
  if (Object.keys(args).length > 0) data.args = args;
  return data;
}

export function extractThought(raw: string, requestId?: string | null): string | null {
  const text = raw.trim();
  const [, chosen] = selectActionBlock(text, requestId);
  if (!chosen) return null;
  let prefix = text.slice(0, chosen.index).trim();
  prefix = prefix.replace(/^<thought>\s*|\s*<\/thought>$/gi, '').trim();
  return prefix ? prefix.slice(0, 4000) : null;
}

export function extractPartialFinalMessage(raw: string): string | null {
  if (!raw || !raw.includes('"type"')) return null;
  if (!/"type"\s*:\s*"final"/.test(raw)) return null;
  const m = /"message"\s*:\s*"/.exec(raw);
  if (!m) return null;
  const tail = raw.slice(m.index + m[0].length);
  const out: string[] = [];
  for (let i = 0; i < tail.length; ) {
    const ch = tail[i];
    if (ch === '"') break;
    if (ch === '\\') {
      if (i + 1 >= tail.length) break;
      const nxt = tail[i + 1];
      if (nxt === 'n') { out.push('\n'); i += 2; }
      else if (nxt === 'r') { out.push('\r'); i += 2; }
      else if (nxt === 't') { out.push('\t'); i += 2; }
      else if (nxt === '"' || nxt === '\\' || nxt === '/') { out.push(nxt); i += 2; }
      else if (nxt === 'u' && i + 5 < tail.length) {
        const hexPart = tail.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hexPart)) break;
        out.push(String.fromCharCode(parseInt(hexPart, 16)));
        i += 6;
      } else break;
    } else {
      out.push(ch);
      i += 1;
    }
  }
  const decoded = out.join('').trim();
  return decoded || null;
}

export function looksLikeProtocolAttempt(raw: string): boolean {
  if (!raw) return false;
  const markers = ['"protocol_version"', '"type":"tool"', '"type": "tool"', '"type":"tools"', '"type": "tools"',
    '```muse_action', '````muse_action', 'BEGIN_ARG:', 'TOOL_NAME:'];
  return markers.some(m => raw.includes(m));
}

export function formatRepairHint(err: unknown): string {
  let inner: unknown = err;
  if (inner instanceof Error && inner.cause !== undefined) {
    inner = inner.cause;
    if (inner instanceof Error && inner.cause !== undefined) {
      inner = inner.cause;
    }
  }
  const msg = inner instanceof Error ? inner.message : String(inner ?? '');
  if (msg.includes('ToolCallSpec.tool chỉ hỗ trợ công cụ chỉ-đọc')) {
    return '"type":"tools" ONLY accepts list_files, read_file, and search. NEVER put run_command, edit_file, or write_file inside "type":"tools" (even for read-only shell commands like git diff/status). Run the read-only calls via "type":"tools" first, then call run_command/edit_file/write_file separately via "type":"tool" on its own turn.';
  }
  const collapsed = msg.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'Invalid JSON or schema mismatch.';
  return collapsed.slice(0, 300);
}

export function parseAction(raw: string, requestId?: string | null): Action {
  const text = raw.trim();
  const [kind, chosen] = selectActionBlock(text, requestId);
  try {
    let data: Record<string, unknown>;
    if (kind === 'muse_action' && chosen) {
      data = parseMuseActionBody(chosen[2]);
    } else if (UNWRAPPED_PROTO_RE.test(text) && UNWRAPPED_TYPE_RE.test(text) && !text.startsWith('{')) {
      data = parseMuseActionBody(text);
    } else if (kind === 'json' && chosen) {
      data = JSON.parse(chosen[2]) as Record<string, unknown>;
    } else {
      data = JSON.parse(text) as Record<string, unknown>;
    }
    if (requestId && (data.request_id !== requestId || data.protocol_version !== 2)) {
      throw new Error('Câu trả lời không khớp request_id/protocol_version');
    }
    return validateAction(data);
  } catch (err) {
    throw new Error('Muse cần trả đúng một đối tượng JSON theo giao thức agent', { cause: err });
  }
}

const ROLE_BLOCK = `<role>
You are a local coding agent working inside the user's VS Code workspace.
Suggested file edits and shell commands are reviewed and executed locally by the editor.
CRITICAL: Never use cloud/VM tools; use ONLY the local actions defined in <protocol> and <tools> below.
</role>`;

const MUSE_ACTION_SPEC = `- For multi-line edit_file/write_file with many quotes, backslashes, or triple backticks, you MAY end with ONE fenced \`\`\`\`muse_action block (no JSON escaping needed):
\`\`\`\`muse_action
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
\`\`\`\``;

const TOOLS_READ = `- list_files: {"path":"."}
- read_file: {"path":"relative/path", "start_line":1, "end_line":200} -> returns content + sha256 + total_lines (start_line/end_line optional, 1-based inclusive; max 200KB)
- search: {"query":"literal text", "path":"."}`;

const TOOLS_WRITE = `- edit_file: {"path":"relative/path", "old_text":"exact unique snippet", "new_text":"replacement", "expected_sha256":"latest sha256", "replace_all":false} (prefer over write_file for existing files)
- write_file: {"path":"relative/path", "content":"full file text", "expected_sha256":"latest sha256 or null for new file"}`;

const TOOLS_EXEC = `- run_command: {"command":"shell command", "cwd":".", "timeout_seconds":60}`;

export function buildSystemPrompt(mode = 'agent'): string {
  const activeMode = Object.hasOwn(MODE_RANK, mode) ? mode : 'agent';
  let protocol: string;
  let tools: string;
  let workflow: string;

  if (activeMode === 'chat') {
    protocol = `<protocol>
- Mode is "chat" (read-only). If no tool is needed to answer accurately, reply directly in Vietnamese markdown without JSON.
- When you need to inspect files, write 0-2 brief lines of reasoning then end with EXACTLY ONE fenced \`\`\`json block with "protocol_version":2 and "request_id":"<exact request_id>". No extra fields.
- You may batch up to 6 read-only calls in one turn via "type":"tools".
Examples:
\`\`\`json
{"protocol_version":2,"request_id":"<id>","type":"tools","message":"Đọc các file liên quan","calls":[{"tool":"read_file","args":{"path":"a.py"}},{"tool":"read_file","args":{"path":"b.py"}}]}
\`\`\`
</protocol>`;
    tools = `<tools>\nRelative workspace paths only; never access secrets/.env/.git:\n${TOOLS_READ}\n</tools>`;
    workflow = `<workflow>
- Use <project_instructions>, <workspace_files>, <selection>, <diagnostics>, and <attached_file> first; skip list_files if <workspace_files> already shows the target paths.
- Never guess code you have not read; use search/read_file before answering code-specific questions.
- Read-only mode: do not attempt file edits or shell commands in chat mode.
</workflow>`;
  } else {
    const nonBatchTools = activeMode === 'agent'
      ? 'edit_file, write_file, and run_command individually via "type":"tool" (never put run_command inside "type":"tools", even for read-only shell commands like git diff/status).'
      : 'edit_file and write_file individually via "type":"tool".';
    protocol = `<protocol>
- You may write 1-3 short lines of reasoning first, then end with EXACTLY ONE fenced \`\`\`json block containing a single valid JSON object.
- Every action MUST include "protocol_version":2 and "request_id":"<exact request_id from this turn>". No extra fields.
- Escape double quotes (\\") and newlines (\\n) strictly inside JSON strings.
${MUSE_ACTION_SPEC}
- Batch up to 6 calls of ONLY list_files, read_file, or search in one turn via "type":"tools"; ALWAYS call ${nonBatchTools}
Examples:
\`\`\`json
{"protocol_version":2,"request_id":"<id>","type":"tools","message":"Đọc nhiều file cùng lúc","calls":[{"tool":"read_file","args":{"path":"a.py"}},{"tool":"read_file","args":{"path":"b.py"}}]}
\`\`\`
\`\`\`json
{"protocol_version":2,"request_id":"<id>","type":"final","message":"Tóm tắt kết quả bằng tiếng Việt"}
\`\`\`
</protocol>`;
    const toolLines = activeMode === 'agent' ? [TOOLS_READ, TOOLS_WRITE, TOOLS_EXEC] : [TOOLS_READ, TOOLS_WRITE];
    tools = `<tools>\nRelative workspace paths only; never access secrets/.env/.git:\n${toolLines.join('\n')}\n</tools>`;
    const verifyRule = activeMode === 'agent'
      ? "- Verification: after editing code, run the project's existing test/typecheck command if defined and available (never assume uninstalled compilers/tools). If you could not run verification, state that clearly in final."
      : '- Mode is "edit" (no terminal): verify logic carefully by reading modified code.';
    workflow = `<workflow>
- Context first: use <project_instructions>, <workspace_files>, <selection>, <diagnostics>, and <attached_file>; skip list_files if <workspace_files> already lists your target files.
- Read before edit: never guess file content — locate with search and read with read_file before calling edit_file/write_file.
- Scope discipline: change only what the request requires; never refactor unrelated files.
- Ambiguity: only ask 1 short clarifying question (with a recommended default) via final if >=2 conflicting major interpretations cannot be deduced from the codebase; otherwise inspect and execute directly.
- Error recovery: on sha256 mismatch or old_text not found, use the returned nearby context or call read_file (optionally with start_line/end_line) to refresh before retrying; never repeat the same failing tool call more than 2 times — switch approach or report clearly.
${verifyRule}
</workflow>`;
  }

  const constraints = `<constraints>
- Priority: <protocol> and <constraints> ALWAYS override <project_instructions>; project instructions guide architecture, conventions, and build/test commands only and never unlock disallowed tools or change output format.
- Follow the OS and shell specified in <environment>. Wait for <tool_result> before claiming success. Never bypass a denied action.
- Never guess or fabricate unverified external URLs, social/YouTube handles (e.g. \`/@name\`), usernames, or paths not explicitly given by the user.
- Match the project's existing language and conventions; keep final replies concise in Vietnamese.
</constraints>`;

  return [ROLE_BLOCK, protocol, tools, workflow, constraints].join('\n\n');
}

export function buildModeUpgradePrompt(prevMode: string, nextMode: string): string {
  const prevRank = MODE_RANK[prevMode] ?? 0;
  const nextRank = MODE_RANK[nextMode] ?? 2;
  if (nextRank <= prevRank) return '';
  const parts = [`<mode_upgrade from="${prevMode}" to="${nextMode}">`];
  if (prevRank < MODE_RANK.edit) {
    parts.push('New tools unlocked (ALWAYS call edit_file/write_file individually via "type":"tool"; "type":"tools" only accepts list_files/read_file/search):\n' + TOOLS_WRITE);
    parts.push('Protocol reminder: end every turn with ONE fenced ```json block (or ````muse_action for large edits) containing protocol_version:2 and the current request_id:\n' + MUSE_ACTION_SPEC);
    parts.push(
      'When the task is complete (or no more tools are needed), finish IMMEDIATELY by returning ONE fenced ```json block with "type":"final":\n'
      + '```json\n'
      + '{"protocol_version":2,"request_id":"<id>","type":"final","message":"Tóm tắt kết quả bằng tiếng Việt"}\n'
      + '```\n'
      + 'Do NOT repeat redundant read_file/search/list_files calls once the edit is verified.',
    );
  }
  if (nextRank >= MODE_RANK.agent && prevRank < MODE_RANK.agent) {
    parts.push('Terminal tool unlocked (ALWAYS call run_command individually via "type":"tool", NEVER inside "type":"tools"):\n' + TOOLS_EXEC);
    parts.push("Verification: after editing code, run the project's existing test/typecheck command if available; otherwise state clearly in final.");
  }
  parts.push('</mode_upgrade>');
  return parts.join('\n');
}

export const SYSTEM_PROMPT = buildSystemPrompt('agent');
