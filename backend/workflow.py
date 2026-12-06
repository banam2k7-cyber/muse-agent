"""Agentic Workflow Layer 1 state machine (Plan -> Execute -> Verify)."""
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import PurePosixPath
import re
import uuid

PLAN_MAX_STEPS = 5


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def detect_workflow_trigger(prompt: str, explicit_workflow: str | None = None) -> tuple[str | None, str]:
    trimmed = (prompt or "").strip()
    if explicit_workflow in {"plan", "execute"}:
        return explicit_workflow, trimmed
    m = re.match(r"^/workflow(?:\s+([\s\S]*))?$", trimmed, re.I)
    if m:
        rest = (m.group(1) or "").strip()
        return "plan", rest or "Lập kế hoạch và thực hiện yêu cầu cho file đang mở."
    return None, prompt


def _strip_step_prefix(line: str) -> str:
    cleaned = re.sub(r"^\s*(?:\d+[.)]|[-*•])\s+", "", line)
    cleaned = re.sub(r"^\[[ xX]\]\s*", "", cleaned)
    return cleaned.replace("**", "").strip()


def parse_workflow_plan(markdown: str, fallback_goal: str) -> dict:
    raw = str(markdown or "").strip()[:12000]
    lines = raw.splitlines()

    section = "none"
    summary_lines: list[str] = []
    step_lines: list[str] = []
    fallback_numbered: list[str] = []
    file_candidates: list[str] = []
    verify_lines: list[str] = []

    for line in lines:
        trimmed = line.strip()
        if not trimmed:
            continue
        hm = re.match(r"^#{1,6}\s+(.+)$", trimmed)
        if hm:
            h = hm.group(1).lower()
            if re.search(r"mục tiêu|goal|tóm tắt|summary", h):
                section = "summary"
            elif re.search(r"bước|step|kế hoạch|plan", h):
                section = "steps"
            elif re.search(r"file|tệp", h):
                section = "files"
            elif re.search(r"kiểm thử|verify|test|xác minh", h):
                section = "verify"
            else:
                section = "none"
            continue

        if re.match(r"^\d+[.)]\s+", trimmed):
            cleaned = _strip_step_prefix(trimmed)
            if cleaned:
                fallback_numbered.append(cleaned[:200])

        if section == "summary":
            summary_lines.append(_strip_step_prefix(trimmed))
        elif section == "steps":
            if re.match(r"^(?:\d+[.)]|[-*•])\s+", trimmed):
                cleaned = _strip_step_prefix(trimmed)
                if cleaned:
                    step_lines.append(cleaned[:200])
        elif section == "files":
            cleaned = _strip_step_prefix(trimmed)
            if cleaned:
                file_candidates.append(cleaned)
        elif section == "verify":
            verify_lines.append(_strip_step_prefix(trimmed))

    chosen_steps = (step_lines or fallback_numbered)[:8]
    if chosen_steps:
        steps = [{"id": f"step-{i + 1}", "title": title, "status": "pending"} for i, title in enumerate(chosen_steps)]
    else:
        steps = [
            {"id": "step-1", "title": "Thực hiện thay đổi theo kế hoạch", "status": "pending"},
            {"id": "step-2", "title": "Kiểm tra và xác minh kết quả", "status": "pending"},
        ]

    first_content = next((ln for ln in lines if ln.strip() and not re.match(r"^#{1,6}\s", ln.strip())), "")
    summary = (summary_lines[0] if summary_lines else (_strip_step_prefix(first_content) or fallback_goal or "Kế hoạch thực thi"))[:240]

    files: list[str] = []

    def push_file(cand: str):
        clean = cand.replace("`", "").replace("'", "").replace('"', "").strip()
        if not clean or len(clean) > 180 or re.search(r"\s{2,}", clean):
            return
        if ("/" in clean or re.search(r"\.[A-Za-z0-9]{1,8}$", clean)) and clean not in files:
            files.append(clean)

    for line in file_candidates:
        for m in re.finditer(r"`([^`]+)`", line):
            push_file(m.group(1))
        push_file(re.split(r"\s+[—–-]\s+", line, maxsplit=1)[0])
    if not files:
        for m in re.finditer(r"`([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})`", raw):
            push_file(m.group(1))
            if len(files) >= 12:
                break

    return {
        "summary": summary,
        "steps": steps,
        "files": files[:12],
        "verify_hint": (verify_lines[0] if verify_lines else "")[:300],
        "raw_markdown": raw,
    }


def create_plan_state(goal: str, existing: dict | None = None) -> dict:
    is_revision = bool(existing and existing.get("plan") and existing.get("phase") in {"plan", "awaiting_approval"})
    if is_revision and existing and existing.get("goal"):
        next_goal = f"{existing['goal']} (Điều chỉnh: {goal})"[:1200]
    else:
        next_goal = goal[:1200]
    return {
        "id": (existing or {}).get("id") if is_revision else str(uuid.uuid4()),
        "goal": next_goal,
        "phase": "plan",
        "plan": deepcopy((existing or {}).get("plan")) if is_revision else None,
        "mutated_files": [],
        "verified": False,
        "verify_attempts": 0,
        "updated_at": _iso_now(),
    }


def complete_plan_phase(state: dict, plan_markdown: str) -> dict:
    next_state = deepcopy(state)
    next_state["phase"] = "awaiting_approval"
    next_state["plan"] = parse_workflow_plan(plan_markdown, next_state.get("goal", ""))
    next_state["updated_at"] = _iso_now()
    return next_state


def start_execute_phase(existing: dict | None, fallback_goal: str) -> dict:
    if existing and existing.get("phase") in {"execute", "verify"}:
        next_state = deepcopy(existing)
        steps = (next_state.get("plan") or {}).get("steps") or []
        if steps and not any(s.get("status") == "in_progress" for s in steps):
            for s in steps:
                if s.get("status") == "pending":
                    s["status"] = "in_progress"
                    break
        next_state["updated_at"] = _iso_now()
        return next_state
    plan = None
    if existing and isinstance(existing.get("plan"), dict):
        plan = deepcopy(existing["plan"])
        steps = plan.get("steps") or []
        for idx, step in enumerate(steps):
            step["status"] = "in_progress" if idx == 0 else "pending"
    return {
        "id": (existing or {}).get("id") or str(uuid.uuid4()),
        "goal": (existing or {}).get("goal") or fallback_goal[:1200],
        "phase": "execute",
        "plan": plan,
        "mutated_files": [],
        "verified": False,
        "verify_attempts": 0,
        "updated_at": _iso_now(),
    }


def record_tool_outcome(state: dict, tool: str, args: dict, result: dict) -> bool:
    if not isinstance(result, dict) or result.get("ok") is not True:
        return False
    changed = False

    if tool in {"write_file", "edit_file"}:
        file_path = args.get("path", "").strip() if isinstance(args.get("path"), str) else ""
        mutated = state.setdefault("mutated_files", [])
        if file_path and file_path not in mutated and len(mutated) < 30:
            mutated.append(file_path)
            changed = True
        if state.get("verified"):
            state["verified"] = False
            changed = True
        steps = (state.get("plan") or {}).get("steps") or []
        if steps:
            base = PurePosixPath(file_path.replace("\\", "/")).name.lower() if file_path else ""
            active_idx = next((i for i, s in enumerate(steps) if s.get("status") == "in_progress"), -1)
            if 0 <= active_idx < len(steps) - 1:
                cur_title = str(steps[active_idx].get("title", "")).lower()
                next_title = str(steps[active_idx + 1].get("title", "")).lower()
                if (base and base in next_title and base not in cur_title) or len(mutated) > active_idx + 1:
                    steps[active_idx]["status"] = "done"
                    steps[active_idx + 1]["status"] = "in_progress"
                    changed = True
    elif tool == "run_command":
        exit_code = result.get("exit_code")
        if exit_code is None or exit_code == 0:
            if (state.get("mutated_files") or state.get("phase") == "verify") and not state.get("verified"):
                state["verified"] = True
                changed = True

    if changed:
        state["updated_at"] = _iso_now()
    return changed


def build_plan_phase_prompt(goal: str, is_revision: bool) -> str:
    heading = "Workflow Phase: PLAN REVISION (Read-only)." if is_revision else "Workflow Phase: PLAN (Read-only)."
    return "\n".join(
        [
            heading,
            f"Goal: {goal}",
            "Inspect only the necessary files using at most 1–2 read-only `tools` batches (`list_files`, `read_file`, `search`). Do NOT call `write_file`, `edit_file`, or `run_command`.",
            "Then respond directly in concise Vietnamese Markdown using this exact structure (no JSON wrapper needed):",
            "### Mục tiêu",
            "<1-2 câu tóm tắt>",
            "### Các bước thực hiện",
            "1. <Bước 1>",
            "2. <Bước 2>",
            "### File dự kiến sửa",
            "- `<đường_dẫn_file>`",
            "### Kiểm thử",
            "<lệnh test/typecheck hoặc cách kiểm tra>",
        ]
    )


def build_plan_finalize_nudge() -> str:
    return (
        "Plan step budget reached. Stop reading files and output the structured Vietnamese Markdown plan right now "
        "(### Mục tiêu, ### Các bước thực hiện, ### File dự kiến sửa, ### Kiểm thử)."
    )


def build_execute_phase_prompt(state: dict) -> str:
    steps = (state.get("plan") or {}).get("steps") or []
    steps_text = "\n".join(f"{i + 1}. {s.get('title', '')}" for i, s in enumerate(steps)) if steps else f"1. {state.get('goal', '')}"
    hint = (state.get("plan") or {}).get("verify_hint")
    verify_line = (
        f"Expected verification: {hint}"
        if hint
        else "Expected verification: Run the relevant test/build/typecheck command if applicable before finishing."
    )
    return "\n".join(
        [
            "Workflow Phase: EXECUTE (Approved Plan).",
            f"Goal: {state.get('goal', '')}",
            "Approved steps:",
            steps_text,
            verify_line,
            'Proceed directly with the changes without repeating read-only inspections already completed in Plan phase. End with {"protocol_version":2,"request_id":"<current request_id>","type":"final","message":"..."} when done.',
        ]
    )


def build_verify_gate_prompt(state: dict) -> str:
    files = ", ".join(state.get("mutated_files") or [])
    hint = (state.get("plan") or {}).get("verify_hint") or "Chạy lệnh test/build/typecheck phù hợp hoặc kiểm tra kỹ file vừa sửa."
    return "\n".join(
        [
            "Workflow Phase: VERIFY GATE (1 pass only).",
            f"Modified files: {files}",
            f"Verification hint: {hint}",
            'You modified files without running a passing verification command afterward. Perform ONE concise verification pass now (e.g. run_command for relevant tests/typecheck, or verify edited files for errors), then return {"protocol_version":2,"request_id":"<current request_id>","type":"final","message":"Tóm tắt kết quả và kiểm chứng bằng tiếng Việt"}.',
        ]
    )


def evaluate_execute_final(state: dict) -> tuple[str, str | None]:
    if (
        state.get("phase") == "execute"
        and len(state.get("mutated_files") or []) > 0
        and not state.get("verified")
        and int(state.get("verify_attempts") or 0) < 1
    ):
        state["phase"] = "verify"
        state["verify_attempts"] = int(state.get("verify_attempts") or 0) + 1
        state["updated_at"] = _iso_now()
        return "verify", build_verify_gate_prompt(state)

    state["phase"] = "completed"
    for step in (state.get("plan") or {}).get("steps") or []:
        step["status"] = "done"
    state["updated_at"] = _iso_now()
    return "complete", None
