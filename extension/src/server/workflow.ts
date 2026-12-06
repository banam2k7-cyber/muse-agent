import * as crypto from 'node:crypto';
import * as path from 'node:path';

export const PLAN_MAX_STEPS = 5;

export type WorkflowPhase = 'plan' | 'awaiting_approval' | 'execute' | 'verify' | 'completed';
export type WorkflowRequestKind = 'plan' | 'execute';
export type WorkflowStepStatus = 'pending' | 'in_progress' | 'done';

export interface WorkflowStep {
  id: string;
  title: string;
  status: WorkflowStepStatus;
}

export interface WorkflowPlan {
  summary: string;
  steps: WorkflowStep[];
  files: string[];
  verify_hint: string;
  raw_markdown: string;
}

export interface WorkflowState {
  id: string;
  goal: string;
  phase: WorkflowPhase;
  plan: WorkflowPlan | null;
  mutated_files: string[];
  verified: boolean;
  verify_attempts: number;
  updated_at: string;
}

export function detectWorkflowTrigger(
  prompt: string,
  explicitWorkflow?: string | null,
): { kind: WorkflowRequestKind | null; cleanPrompt: string } {
  const trimmed = (prompt || '').trim();
  if (explicitWorkflow === 'plan' || explicitWorkflow === 'execute') {
    return { kind: explicitWorkflow, cleanPrompt: trimmed };
  }
  const slashMatch = trimmed.match(/^\/workflow(?:\s+([\s\S]*))?$/i);
  if (slashMatch) {
    const rest = (slashMatch[1] || '').trim();
    return {
      kind: 'plan',
      cleanPrompt: rest || 'Lập kế hoạch và thực hiện yêu cầu cho file đang mở.',
    };
  }
  return { kind: null, cleanPrompt: prompt };
}

function stripStepPrefix(line: string): string {
  return line
    .replace(/^\s*(?:\d+[.)]|[-*•])\s+/, '')
    .replace(/^\[[ xX]\]\s*/, '')
    .replace(/\*\*/g, '')
    .trim();
}

export function parseWorkflowPlan(markdown: string, fallbackGoal: string): WorkflowPlan {
  const raw = String(markdown || '').trim().slice(0, 12000);
  const lines = raw.split(/\r?\n/);

  let section: 'none' | 'summary' | 'steps' | 'files' | 'verify' = 'none';
  const summaryLines: string[] = [];
  const stepLines: string[] = [];
  const fallbackNumbered: string[] = [];
  const fileCandidates: string[] = [];
  const verifyLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      const h = headingMatch[1].toLowerCase();
      if (/mục tiêu|goal|tóm tắt|summary/.test(h)) section = 'summary';
      else if (/bước|step|kế hoạch|plan/.test(h)) section = 'steps';
      else if (/file|tệp/.test(h)) section = 'files';
      else if (/kiểm thử|verify|test|xác minh/.test(h)) section = 'verify';
      else section = 'none';
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const cleaned = stripStepPrefix(trimmed);
      if (cleaned) fallbackNumbered.push(cleaned.slice(0, 200));
    }

    if (section === 'summary') {
      summaryLines.push(stripStepPrefix(trimmed));
    } else if (section === 'steps') {
      if (/^(?:\d+[.)]|[-*•])\s+/.test(trimmed)) {
        const cleaned = stripStepPrefix(trimmed);
        if (cleaned) stepLines.push(cleaned.slice(0, 200));
      }
    } else if (section === 'files') {
      const cleaned = stripStepPrefix(trimmed);
      if (cleaned) fileCandidates.push(cleaned);
    } else if (section === 'verify') {
      verifyLines.push(stripStepPrefix(trimmed));
    }
  }

  const chosenSteps = (stepLines.length ? stepLines : fallbackNumbered).slice(0, 8);
  const steps: WorkflowStep[] = chosenSteps.length
    ? chosenSteps.map((title, idx) => ({ id: `step-${idx + 1}`, title, status: 'pending' }))
    : [
        { id: 'step-1', title: 'Thực hiện thay đổi theo kế hoạch', status: 'pending' },
        { id: 'step-2', title: 'Kiểm tra và xác minh kết quả', status: 'pending' },
      ];

  const firstContent = lines.find(l => l.trim() && !/^#{1,6}\s/.test(l.trim())) || '';
  const summary = (summaryLines[0] || stripStepPrefix(firstContent) || fallbackGoal || 'Kế hoạch thực thi')
    .slice(0, 240);

  const files: string[] = [];
  const pushFile = (cand: string) => {
    const clean = cand.replace(/[`'"]/g, '').trim();
    if (!clean || clean.length > 180 || /\s{2,}/.test(clean)) return;
    if ((clean.includes('/') || /\.[a-zA-Z0-9]{1,8}$/.test(clean)) && !files.includes(clean)) {
      files.push(clean);
    }
  };
  for (const line of fileCandidates) {
    for (const m of line.matchAll(/`([^`]+)`/g)) pushFile(m[1]);
    pushFile(line.split(/\s+[—–-]\s+/)[0]);
  }
  if (!files.length) {
    for (const m of raw.matchAll(/`([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})`/g)) {
      pushFile(m[1]);
      if (files.length >= 12) break;
    }
  }

  return {
    summary,
    steps,
    files: files.slice(0, 12),
    verify_hint: (verifyLines[0] || '').slice(0, 300),
    raw_markdown: raw,
  };
}

export function createPlanState(goal: string, existing?: WorkflowState | null): WorkflowState {
  const isRevision = Boolean(existing?.plan && (existing.phase === 'plan' || existing.phase === 'awaiting_approval'));
  const nextGoal = isRevision && existing?.goal
    ? `${existing.goal} (Điều chỉnh: ${goal})`.slice(0, 1200)
    : goal.slice(0, 1200);
  return {
    id: isRevision && existing?.id ? existing.id : crypto.randomUUID(),
    goal: nextGoal,
    phase: 'plan',
    plan: isRevision ? (existing?.plan ?? null) : null,
    mutated_files: [],
    verified: false,
    verify_attempts: 0,
    updated_at: new Date().toISOString(),
  };
}

export function completePlanPhase(state: WorkflowState, planMarkdown: string): WorkflowState {
  return {
    ...state,
    phase: 'awaiting_approval',
    plan: parseWorkflowPlan(planMarkdown, state.goal),
    updated_at: new Date().toISOString(),
  };
}

export function startExecutePhase(existing: WorkflowState | null, fallbackGoal: string): WorkflowState {
  if (existing && (existing.phase === 'execute' || existing.phase === 'verify')) {
    const plan = existing.plan
      ? {
          ...existing.plan,
          steps: existing.plan.steps.map(s => ({ ...s })),
        }
      : null;
    if (plan && plan.steps.length && !plan.steps.some(s => s.status === 'in_progress')) {
      const nextPending = plan.steps.find(s => s.status === 'pending');
      if (nextPending) nextPending.status = 'in_progress';
    }
    return {
      ...existing,
      plan,
      mutated_files: [...(existing.mutated_files || [])],
      updated_at: new Date().toISOString(),
    };
  }
  const plan = existing?.plan
    ? {
        ...existing.plan,
        steps: existing.plan.steps.map((s, idx) => ({
          ...s,
          status: (idx === 0 ? 'in_progress' : 'pending') as WorkflowStepStatus,
        })),
      }
    : null;
  return {
    id: existing?.id || crypto.randomUUID(),
    goal: existing?.goal || fallbackGoal.slice(0, 1200),
    phase: 'execute',
    plan,
    mutated_files: [],
    verified: false,
    verify_attempts: 0,
    updated_at: new Date().toISOString(),
  };
}

export function recordToolOutcome(
  state: WorkflowState,
  tool: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): boolean {
  if (!result || result.ok !== true) return false;
  let changed = false;

  if (tool === 'write_file' || tool === 'edit_file') {
    const filePath = typeof args.path === 'string' ? args.path.trim() : '';
    if (filePath && !state.mutated_files.includes(filePath) && state.mutated_files.length < 30) {
      state.mutated_files.push(filePath);
      changed = true;
    }
    if (state.verified) {
      state.verified = false;
      changed = true;
    }
    const steps = state.plan?.steps;
    if (steps && steps.length) {
      const base = filePath ? path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase() : '';
      const activeIdx = steps.findIndex(s => s.status === 'in_progress');
      if (activeIdx >= 0 && activeIdx < steps.length - 1) {
        const currentTitle = steps[activeIdx].title.toLowerCase();
        const nextTitle = steps[activeIdx + 1].title.toLowerCase();
        if ((base && nextTitle.includes(base) && !currentTitle.includes(base)) || state.mutated_files.length > activeIdx + 1) {
          steps[activeIdx].status = 'done';
          steps[activeIdx + 1].status = 'in_progress';
          changed = true;
        }
      }
    }
  } else if (tool === 'run_command') {
    const exitCode = result.exit_code;
    if (exitCode === undefined || exitCode === 0) {
      if ((state.mutated_files.length > 0 || state.phase === 'verify') && !state.verified) {
        state.verified = true;
        changed = true;
      }
    }
  }

  if (changed) {
    state.updated_at = new Date().toISOString();
  }
  return changed;
}

export function evaluateExecuteFinal(state: WorkflowState): { action: 'verify'; prompt: string } | { action: 'complete' } {
  if (state.phase === 'execute' && state.mutated_files.length > 0 && !state.verified && state.verify_attempts < 1) {
    state.phase = 'verify';
    state.verify_attempts += 1;
    state.updated_at = new Date().toISOString();
    return { action: 'verify', prompt: buildVerifyGatePrompt(state) };
  }
  state.phase = 'completed';
  if (state.plan?.steps) {
    for (const s of state.plan.steps) s.status = 'done';
  }
  state.updated_at = new Date().toISOString();
  return { action: 'complete' };
}

export function buildPlanPhasePrompt(goal: string, isRevision: boolean): string {
  const heading = isRevision
    ? 'Workflow Phase: PLAN REVISION (Read-only).'
    : 'Workflow Phase: PLAN (Read-only).';
  return [
    heading,
    `Goal: ${goal}`,
    'Inspect only the necessary files using at most 1–2 read-only `tools` batches (`list_files`, `read_file`, `search`). Do NOT call `write_file`, `edit_file`, or `run_command`.',
    'Then respond directly in concise Vietnamese Markdown using this exact structure (no JSON wrapper needed):',
    '### Mục tiêu',
    '<1-2 câu tóm tắt>',
    '### Các bước thực hiện',
    '1. <Bước 1>',
    '2. <Bước 2>',
    '### File dự kiến sửa',
    '- `<đường_dẫn_file>`',
    '### Kiểm thử',
    '<lệnh test/typecheck hoặc cách kiểm tra>',
  ].join('\n');
}

export function buildPlanFinalizeNudge(): string {
  return 'Plan step budget reached. Stop reading files and output the structured Vietnamese Markdown plan right now (### Mục tiêu, ### Các bước thực hiện, ### File dự kiến sửa, ### Kiểm thử).';
}

export function buildExecutePhasePrompt(state: WorkflowState): string {
  const stepsText = state.plan?.steps.length
    ? state.plan.steps.map((s, i) => `${i + 1}. ${s.title}`).join('\n')
    : `1. ${state.goal}`;
  const verifyLine = state.plan?.verify_hint
    ? `Expected verification: ${state.plan.verify_hint}`
    : 'Expected verification: Run the relevant test/build/typecheck command if applicable before finishing.';
  return [
    'Workflow Phase: EXECUTE (Approved Plan).',
    `Goal: ${state.goal}`,
    'Approved steps:',
    stepsText,
    verifyLine,
    'Proceed directly with the changes without repeating read-only inspections already completed in Plan phase. End with {"protocol_version":2,"request_id":"<current request_id>","type":"final","message":"..."} when done.',
  ].join('\n');
}

export function buildVerifyGatePrompt(state: WorkflowState): string {
  const files = state.mutated_files.join(', ');
  const hint = state.plan?.verify_hint || 'Chạy lệnh test/build/typecheck phù hợp hoặc kiểm tra kỹ file vừa sửa.';
  return [
    'Workflow Phase: VERIFY GATE (1 pass only).',
    `Modified files: ${files}`,
    `Verification hint: ${hint}`,
    'You modified files without running a passing verification command afterward. Perform ONE concise verification pass now (e.g. run_command for relevant tests/typecheck, or verify edited files for errors), then return {"protocol_version":2,"request_id":"<current request_id>","type":"final","message":"Tóm tắt kết quả và kiểm chứng bằng tiếng Việt"}.',
  ].join('\n');
}
