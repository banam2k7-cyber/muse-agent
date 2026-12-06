import type { SessionEvent } from './store';

// Deterministic, zero-LLM history compaction. Mirrored 1:1 by backend/compaction.py.
export const COMPACT_EVENT_THRESHOLD = 14;
export const COMPACT_CHAR_THRESHOLD = 28000;
export const KEEP_RECENT_EVENTS = 8;
export const MAX_COMPACTED_CHARS = 8000;
export const AUTO_COMPACT_TURNS = 16;

const TRUNCATED_NOTE = '\n... [compacted summary truncated]';
const MAX_GOALS = 5;
const MAX_FILES = 30;
const MAX_COMMANDS = 10;
const MAX_ISSUES = 8;
const MAX_PROGRESS = 6;

type Rec = Record<string, unknown>;

function asRec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}

function clip(value: unknown, max: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, Math.max(0, max - 1)) + '…' : text;
}

function pushUnique(list: string[], value: string): void {
  if (value && !list.includes(value)) list.push(value);
}

interface FileState { status: string; sha256?: string; lines?: number }
interface CommandState { cmd: string; ok: boolean; exit?: number; error: string }
interface Issue { tool: string; path: string; kind: 'error' | 'diag'; text: string }
interface PendingCall { tool: string; args: Rec }

function firstNonEmptyLine(text: unknown): string {
  if (typeof text !== 'string') return '';
  for (const line of text.split(/\r?\n/)) {
    if (line.trim()) return line;
  }
  return '';
}

export function compactEvents(events: SessionEvent[], totalEvents?: number): string {
  const goals: string[] = [];
  const files = new Map<string, FileState>();
  const commands: CommandState[] = [];
  let issues: Issue[] = [];
  const progress: string[] = [];
  let pending: PendingCall[] = [];

  for (const event of events) {
    const data = asRec(event.data);
    if (event.role === 'user') {
      pushUnique(goals, clip(data.prompt, 240));
      pending = [];
    } else if (event.role === 'assistant') {
      if (data.type === 'tool') {
        pending = [{ tool: String(data.tool ?? ''), args: asRec(data.args) }];
      } else if (data.type === 'tools' && Array.isArray(data.calls)) {
        pending = data.calls.map(c => ({ tool: String(asRec(c).tool ?? ''), args: asRec(asRec(c).args) }));
      } else {
        pending = [];
      }
      const message = clip(data.message, 200);
      if (message) {
        const at = progress.indexOf(message);
        if (at !== -1) progress.splice(at, 1);
        progress.push(message);
      }
    } else if (event.role === 'tool') {
      const tool = String(data.tool ?? '');
      const at = pending.findIndex(c => c.tool === tool);
      const call: PendingCall | undefined = at === -1 ? undefined : pending.splice(at, 1)[0];
      const ok = Boolean(data.ok);
      const pathVal = typeof data.path === 'string' && data.path
        ? data.path
        : (typeof call?.args.path === 'string' ? call.args.path : '');
      const isFileTool = tool === 'read_file' || tool === 'write_file' || tool === 'edit_file';

      if (isFileTool && pathVal) {
        const prev = files.get(pathVal);
        const sha = typeof data.sha256 === 'string' && data.sha256
          ? data.sha256
          : (typeof data.current_sha256 === 'string' && data.current_sha256 ? data.current_sha256 : undefined);
        if (ok) {
          files.delete(pathVal);
          files.set(pathVal, {
            status: tool === 'read_file' ? 'read' : (tool === 'write_file' && data.created ? 'created' : 'edited'),
            sha256: sha ?? prev?.sha256,
            lines: typeof data.total_lines === 'number' ? data.total_lines : undefined,
          });
        } else if (sha) {
          files.delete(pathVal);
          files.set(pathVal, { status: prev?.status ?? 'read', sha256: sha, lines: prev?.lines });
        }
      }

      if (tool === 'run_command') {
        commands.push({
          cmd: clip(call?.args.command ?? 'run_command', 120) || 'run_command',
          ok,
          exit: typeof data.exit_code === 'number' ? data.exit_code : undefined,
          error: ok ? '' : clip(data.error || firstNonEmptyLine(data.output) || (data.timed_out ? 'timed out' : ''), 120),
        });
      }

      if (ok) {
        // A later success clears the same failed call, and any edit/write clears everything on that path.
        const mutates = tool === 'write_file' || tool === 'edit_file';
        issues = issues.filter(i => {
          if (i.kind === 'error' && i.tool === tool && i.path === pathVal) return false;
          if (mutates && pathVal && i.path === pathVal) return false;
          return true;
        });
        if (mutates && Array.isArray(data.diagnostics)) {
          for (const raw of data.diagnostics) {
            const d = asRec(raw);
            const dp = String(d.path || pathVal);
            issues.push({
              tool, path: pathVal, kind: 'diag',
              text: clip(`${dp}:${d.line ?? ''} [${d.severity || 'error'}] ${d.message ?? ''}`, 160),
            });
          }
        }
      } else {
        const reason = data.error || (data.denied ? 'denied' : data.timed_out ? 'timed out' : data.cancelled ? 'cancelled' : 'failed');
        issues = issues.filter(i => !(i.kind === 'error' && i.tool === tool && i.path === pathVal));
        issues.push({
          tool, path: pathVal, kind: 'error',
          text: clip(`${tool}${pathVal ? ' ' + pathVal : ''}: ${reason}`, 160),
        });
      }
    }
  }

  const sections: string[] = [];
  if (goals.length) {
    const picked = goals.length > MAX_GOALS ? [goals[0], ...goals.slice(-(MAX_GOALS - 1))] : goals;
    sections.push(`<goals>\n${picked.map(g => `- ${g}`).join('\n')}\n</goals>`);
  }
  if (files.size) {
    const rows = [...files.entries()].slice(-MAX_FILES).map(([p, s]) =>
      `- ${p} [${s.status}]${s.sha256 ? ` sha256=${s.sha256}` : ''}${s.lines !== undefined ? ` lines=${s.lines}` : ''}`);
    sections.push(`<files_state>\n${rows.join('\n')}\n</files_state>`);
  }
  if (commands.length) {
    const rows = commands.slice(-MAX_COMMANDS).map(c =>
      `- ${c.cmd} -> ok=${c.ok ? 'true' : 'false'}${c.exit !== undefined ? ` exit=${c.exit}` : ''}${!c.ok && c.error ? ` | ${c.error}` : ''}`);
    sections.push(`<commands>\n${rows.join('\n')}\n</commands>`);
  }
  if (issues.length) {
    sections.push(`<unresolved_issues>\n${issues.slice(-MAX_ISSUES).map(i => `- ${i.text}`).join('\n')}\n</unresolved_issues>`);
  }
  if (progress.length) {
    sections.push(`<progress>\n${progress.slice(-MAX_PROGRESS).map(p => `- ${p}`).join('\n')}\n</progress>`);
  }

  const open = `<compacted_history compacted_events="${events.length}" total_events="${totalEvents ?? events.length}">\n`;
  const close = '\n</compacted_history>';
  let body = sections.join('\n');
  if (open.length + body.length + close.length > MAX_COMPACTED_CHARS) {
    body = body.slice(0, Math.max(0, MAX_COMPACTED_CHARS - open.length - close.length - TRUNCATED_NOTE.length)) + TRUNCATED_NOTE;
  }
  return open + body + close;
}

export interface CompactionOptions {
  eventThreshold?: number;
  charThreshold?: number;
  keepRecent?: number;
  renderedLength?: number;
}

export interface CompactionResult {
  compactedBlock: string;
  recentEvents: SessionEvent[];
  projectInstructions?: string;
  compactedCount: number;
}

function instructionsOf(event: SessionEvent): string {
  if (event.role !== 'user') return '';
  const v = asRec(event.data).project_instructions;
  return typeof v === 'string' ? v.trim() : '';
}

export function selectEventsWithCompaction(history: SessionEvent[], options: CompactionOptions = {}): CompactionResult {
  const eventThreshold = options.eventThreshold ?? COMPACT_EVENT_THRESHOLD;
  const charThreshold = options.charThreshold ?? COMPACT_CHAR_THRESHOLD;
  const keepRecent = options.keepRecent ?? KEEP_RECENT_EVENTS;
  const { renderedLength } = options;

  const needed = history.length > eventThreshold
    || (renderedLength !== undefined && renderedLength > charThreshold && history.length > Math.min(keepRecent, 6));
  if (!needed) return { compactedBlock: '', recentEvents: history, compactedCount: 0 };

  const splitIdx = Math.max(1, history.length - keepRecent);
  const older = history.slice(0, splitIdx);
  let recent = history.slice(splitIdx);

  let latestUser: SessionEvent | undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'user') { latestUser = history[i]; break; }
  }
  if (latestUser && !recent.includes(latestUser)) recent = [latestUser, ...recent];

  let projectInstructions: string | undefined;
  if (!recent.some(ev => instructionsOf(ev))) {
    for (let i = older.length - 1; i >= 0; i--) {
      const instr = instructionsOf(older[i]);
      if (instr) { projectInstructions = instr; break; }
    }
  }

  return {
    compactedBlock: compactEvents(older, history.length),
    recentEvents: recent,
    projectInstructions,
    compactedCount: older.length,
  };
}
