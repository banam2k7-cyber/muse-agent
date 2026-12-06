import asyncio
from collections import deque
import json
import os
from pathlib import Path
import re
import sys
import time
import unicodedata
import uuid
from urllib.parse import urlparse

from .attachments import AttachmentStore
from .compaction import (
    AUTO_COMPACT_TURNS,
    COMPACT_CHAR_THRESHOLD,
    COMPACT_EVENT_THRESHOLD,
    KEEP_RECENT_EVENTS,
    compact_events,
    select_events_with_compaction,
)
from .config import Settings
from .protocol import (
    Action,
    MODE_RANK,
    build_mode_upgrade_prompt,
    build_system_prompt,
    extract_partial_final_message,
    extract_thought,
    format_repair_hint,
    looks_like_protocol_attempt,
    parse_action,
)

_SNAPSHOT_JS = Path(__file__).resolve().with_name('browser_dom.js').read_text('utf-8')

_COMPOSER_ATTACH_SCAN_JS = """({ sel, mode }) => {
  const roots = [];
  const addRoot = el => { if (el && !roots.includes(el)) roots.push(el); };
  const overlay = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
  if (overlay) {
    addRoot(overlay.closest('form') || overlay.parentElement?.parentElement?.parentElement || overlay.parentElement);
  }
  const textarea = document.querySelector(sel) || document.querySelector('textarea');
  if (textarea) {
    const form = textarea.closest('form');
    if (form) addRoot(form);
    let cur = textarea.parentElement;
    for (let i = 0; i < 4 && cur; i++, cur = cur.parentElement) addRoot(cur);
  }
  const isBubble = e => Boolean(
    e.closest('[class*="chat-user-bubble"], [class*="group/msg"], [class*="hatch-chat-groupable-bubble"], [data-message-role]')
  );
  const vis = e => {
    const st = getComputedStyle(e);
    return st.display !== 'none' && st.visibility !== 'hidden' && e.getClientRects().length > 0;
  };
  if (mode === 'prepare') {
    const removeBtns = new Set();
    for (const r of roots) {
      for (const b of r.querySelectorAll('button')) {
        const label = (b.getAttribute('aria-label') || '').trim();
        if (/remove\\s*attachment|移除附件|删除附件|xóa tệp/i.test(label) && !isBubble(b)) removeBtns.add(b);
      }
    }
    for (const b of removeBtns) { try { b.click(); } catch {} }
    let targetInput = null;
    for (const r of roots) {
      const cand = r.querySelector('input[type="file"]');
      if (cand instanceof HTMLInputElement) { targetInput = cand; break; }
    }
    if (!targetInput) {
      const fallback = document.querySelector('input[type="file"]');
      if (fallback instanceof HTMLInputElement) targetInput = fallback;
    }
    for (const el of document.querySelectorAll('input[type="file"][data-bridge-file-input="1"]')) {
      el.removeAttribute('data-bridge-file-input');
    }
    if (!targetInput) return { found: false };
    try { targetInput.value = ''; } catch {}
    targetInput.setAttribute('data-bridge-file-input', '1');
    return { found: true };
  }
  const seenChips = new Set();
  for (const r of roots) {
    for (const b of r.querySelectorAll('button')) {
      const label = (b.getAttribute('aria-label') || '').trim();
      if (/remove\\s*attachment|移除附件|删除附件|xóa tệp/i.test(label) && !isBubble(b) && vis(b)) seenChips.add(b);
    }
  }
  const inp = document.querySelector('input[type="file"][data-bridge-file-input="1"]');
  return {
    chips: seenChips.size,
    inputCount: inp && inp.files ? inp.files.length : 0,
    isMuseComposer: Boolean(overlay),
  };
}"""


class BrowserReplyError(ValueError):
    def __init__(self, raw: str):
        super().__init__("Muse cần trả đúng một đối tượng JSON theo giao thức agent")
        self.raw_reply = raw[:12000]

class DeliveryUnknown(ValueError):
    state = 'needs_reconciliation'


_CJK_CHARS_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]")
_QUOTA_EXHAUSTED_RE = re.compile(
    r"weekly limit reached|usage limit reached|out of credits|insufficient credits|"
    r"limit reached|hết lượt|đạt giới hạn|额度已用完|额度不足",
    re.I,
)
_SERVICE_BUSY_RE = re.compile(
    r"service is temporarily unavailable|temporarily busy|high demand|"
    r"please try again later|too many requests|rate limit exceeded|"
    r"something went wrong.{0,40}try again|服务繁忙|系统繁忙|请稍后重试",
    re.I,
)
_LOGIN_WALL_RE = re.compile(
    r"\b(log in|sign in|create an account|use another account)\b|đăng nhập|登录",
    re.I,
)


def estimate_tokens(text: str | None) -> int:
    """Roughly estimate tokens: 1 per CJK char, 1 per 4 non-CJK chars (ceiling)."""
    if not text:
        return 0
    cjk = len(_CJK_CHARS_RE.findall(text))
    return cjk + -(-(len(text) - cjk) // 4)


def parse_quota_text(txt: str) -> dict:
    """Parse Muse Settings -> Usage text across English, Chinese, and Vietnamese labels."""
    normalized = unicodedata.normalize("NFKC", txt or "")
    lines = [ln.strip() for ln in normalized.splitlines() if ln.strip()]
    start = next(
        (i + 1 for i, ln in enumerate(lines) if ln.lower() in ("usage", "用量", "使用量", "mức sử dụng")),
        0,
    )
    lines = lines[start:]
    end = next(
        (i for i, ln in enumerate(lines) if ln.lower() in ("language", "语言", "語言", "ngôn ngữ")),
        len(lines),
    )
    lines = lines[:end]
    out: dict = {"raw": "\n".join(lines[:40])}
    for ln in lines:
        if re.fullmatch(r".{1,60}?(?:\s+plan|計劃|计划|方案|gói)", ln, re.I):
            out["plan"] = ln
            break
    text = "\n".join(lines)
    reset = re.search(r"Weekly limit resets? on ([^\n]+)", text, re.I)
    if not reset:
        reset = re.search(
            r"(?:每(?:週|周|星期)|週|周)(?:上限|限額|限额|額度|额度)(?:會|会|將|将)?(?:於|于|在)\s*([^\n]+?)\s*(?:重設|重置)",
            text,
        )
    if reset:
        out["weekly_reset"] = reset.group(1).strip()

    extra_at = next(
        (
            i
            for i, ln in enumerate(lines)
            if re.match(
                r"^(?:(?:Additional|Extra)\s+tokens|(?:額外|额外)(?:的)?(?:符元|符記|代幣|代币|令牌|憑證|凭证|tokens))",
                ln,
                re.I,
            )
        ),
        len(lines),
    )

    def percentage(line: str):
        m = re.search(r"(\d+(?:\.\d+)?)\s*%\s*(?:used\b|已(?:使)?用)", line, re.I)
        if not m:
            m = re.search(r"已(?:使)?用\s*(\d+(?:\.\d+)?)\s*%", line)
        if not m:
            return None
        value = float(m.group(1))
        if not 0 <= value <= 100:
            return None
        return int(value) if value.is_integer() else value

    for ln in lines[:extra_at]:
        value = percentage(ln)
        if value is not None:
            out["weekly_used_pct"] = value
            break
    for ln in lines[extra_at:]:
        value = percentage(ln)
        if value is not None:
            out["extra_used_pct"] = value
            left = re.search(r"\(([^)]+)\)", ln)
            if left:
                out["extra_left"] = left.group(1).strip()
            break
    if re.search(r"Never expires|永不過期|永不过期", text, re.I):
        out["extra_expires"] = "never"
    out["found"] = "weekly_used_pct" in out
    return out


def detect_muse_service_issue(text: str) -> tuple[str, str] | None:
    """Detect short, non-code Muse service busy or quota exhaustion replies."""
    clean = re.sub(r"\s+", " ", text or "").strip()
    if not clean or len(clean) > 600 or "```" in clean:
        return None
    if _QUOTA_EXHAUSTED_RE.search(clean):
        return (
            "quota_exceeded",
            "Tài khoản Muse đã chạm giới hạn sử dụng (quota). Kiểm tra Hạn mức trong Cấu hình hoặc chờ reset.",
        )
    if _SERVICE_BUSY_RE.search(clean):
        return (
            "service_busy",
            "Hệ thống Muse đang tạm bận hoặc quá tải. Vui lòng thử lại sau giây lát.",
        )
    return None


def _xml_attr(value) -> str:
    return str(value).replace('&', '&amp;').replace('"', '&quot;').replace('\n', ' ')


def _format_event(event: dict, truncate: bool = False, include_project_instructions: bool = True) -> str:
    role = event.get('role')
    data = event.get('data') if isinstance(event.get('data'), dict) else {}
    if role == 'user':
        parts = []
        if include_project_instructions and data.get('project_instructions'):
            instr = str(data['project_instructions']).strip()
            if truncate and len(instr) > 2500:
                instr = instr[:2500] + '\n[truncated]'
            if instr:
                parts.append(f"<project_instructions>\n{instr}\n</project_instructions>")
        if data.get('environment'):
            parts.append(f"<environment>{data['environment']}</environment>")
        attrs = []
        if data.get('mode'):
            attrs.append(f'mode="{_xml_attr(data["mode"])}"')
        if data.get('active_file'):
            attrs.append(f'active_file="{_xml_attr(data["active_file"])}"')
        attr_str = (' ' + ' '.join(attrs)) if attrs else ''
        parts.append(f"<user_request{attr_str}>\n{data.get('prompt', '')}\n</user_request>")
        sel = data.get('selection')
        if isinstance(sel, dict) and sel.get('text'):
            parts.append(f"<selection path=\"{_xml_attr(sel.get('path', ''))}\" lines=\"{sel.get('start_line', '')}-{sel.get('end_line', '')}\">\n{sel['text']}\n</selection>")
        diags = data.get('diagnostics')
        if isinstance(diags, list) and diags:
            lines = [f"- {d.get('path', '')}:{d.get('line', '')} [{d.get('severity', 'error')}] {d.get('message', '')}" for d in diags]
            parts.append("<diagnostics>\n" + "\n".join(lines) + "\n</diagnostics>")
        attached = data.get('attached_files')
        if isinstance(attached, list):
            for item in attached:
                if isinstance(item, dict) and item.get('path'):
                    content = str(item.get('content', ''))
                    if truncate and len(content) > 12000:
                        content = content[:12000] + '\n[truncated]'
                    parts.append(f"<attached_file path=\"{_xml_attr(item['path'])}\">\n{content}\n</attached_file>")
        attached_imgs = data.get('attached_images')
        if isinstance(attached_imgs, list) and attached_imgs:
            desc = ", ".join(f"{img.get('name', 'image')} ({img.get('mime', 'image')})" for img in attached_imgs if isinstance(img, dict))
            if desc:
                parts.append(f'<attached_images count="{len(attached_imgs)}">{desc}</attached_images>')
        ws_files = data.get('workspace_files')
        if isinstance(ws_files, list) and ws_files:
            listed = [str(p) for p in ws_files[:80] if p]
            if listed:
                parts.append("<workspace_files>\n" + "\n".join(listed) + "\n</workspace_files>")
        return "\n".join(parts)

    if role == 'tool':
        tool = data.get('tool', 'tool')
        ok = 'true' if data.get('ok') else 'false'
        attrs = [f'tool="{_xml_attr(tool)}"', f'ok="{ok}"']
        for key in ('path', 'sha256', 'current_sha256', 'exit_code', 'replacements', 'start_line', 'end_line', 'total_lines', 'diagnostics_count'):
            if data.get(key) is not None:
                attrs.append(f'{key}="{_xml_attr(data[key])}"')
        for flag in ('denied', 'timed_out', 'cancelled', 'truncated', 'created'):
            if data.get(flag):
                attrs.append(f'{flag}="true"')
        body_parts = []
        if data.get('error'):
            body_parts.append(f"Error: {data['error']}")
        for key in ('content', 'output'):
            val = data.get(key)
            if isinstance(val, str) and val:
                if truncate and len(val) > 12000:
                    val = val[:12000] + '\n[truncated]'
                body_parts.append(val)
        if isinstance(data.get('files'), list):
            body_parts.append("\n".join(str(f) for f in data['files']))
        if isinstance(data.get('matches'), list):
            body_parts.append("\n".join(f"{m.get('path')}:{m.get('line')}: {m.get('text')}" for m in data['matches']))
        if isinstance(data.get('match_lines'), list) and data['match_lines']:
            body_parts.append(f"Matched lines: {', '.join(str(x) for x in data['match_lines'])}")
        if isinstance(data.get('nearby_snippet'), str) and data['nearby_snippet']:
            snippet = data['nearby_snippet']
            if truncate and len(snippet) > 2000:
                snippet = snippet[:2000] + '\n[truncated]'
            h_start = '?' if data.get('hint_start_line') is None else data.get('hint_start_line')
            h_end = '?' if data.get('hint_end_line') is None else data.get('hint_end_line')
            body_parts.append(f"[Nearby context lines {h_start}-{h_end}]:\n{snippet}")
        tool_diags = data.get('diagnostics')
        if isinstance(tool_diags, list) and tool_diags:
            diag_lines = []
            for d in tool_diags[:15]:
                if not isinstance(d, dict):
                    continue
                src = f" ({d['source']})" if d.get('source') else ''
                dp = d.get('path') or data.get('path', '')
                line = '' if d.get('line') is None else d.get('line')
                sev = d.get('severity') or 'error'
                msg = '' if d.get('message') is None else d.get('message')
                diag_lines.append(f"- {dp}:{line} [{sev}] {msg}{src}")
            body_parts.append(f"[Post-edit diagnostics ({len(tool_diags)})]:\n" + "\n".join(diag_lines))
        body = "\n".join(body_parts).strip()
        if body:
            return f"<tool_result {' '.join(attrs)}>\n{body}\n</tool_result>"
        return f"<tool_result {' '.join(attrs)} />"

    if role == 'assistant':
        kind = data.get('type')
        if kind == 'tool':
            args = dict(data.get('args') or {})
            if truncate and isinstance(args.get('content'), str) and len(args['content']) > 12000:
                args['content'] = '[omitted; read_file before editing again]'
            return f"<assistant_action tool=\"{_xml_attr(data.get('tool', ''))}\">{json.dumps(args, ensure_ascii=False)}</assistant_action>"
        if kind == 'tools':
            calls = data.get('calls') or []
            return f"<assistant_actions>{json.dumps(calls, ensure_ascii=False)}</assistant_actions>"
        return f"<assistant_reply>{data.get('message', '')}</assistant_reply>"

    if role == 'system' and data.get('message'):
        return f"<system_note>{data['message']}</system_note>"
    return ''


def context_payload(history, cursor=0, bootstrap=True):
    """Build clean, high-signal XML context without redundant echoes or metadata noise."""
    selected = [event for index, event in enumerate(history) if event.get('id', index+1) > cursor] if not bootstrap else history[-30:]
    if not bootstrap:
        # In an active thread, Muse already sees its own previous assistant turn right above.
        selected = [event for event in selected if event.get('role') != 'assistant']
    else:
        goals = [event for event in history if event['role'] == 'user']
        if goals and goals[-1] not in selected:
            selected = [goals[-1], *selected]

    def render(items, truncate=False):
        return "\n".join(
            block for block in (
                _format_event(ev, truncate=truncate, include_project_instructions=bootstrap)
                for ev in items
            ) if block
        )

    encoded = render(selected, truncate=False)
    if bootstrap and (len(history) > COMPACT_EVENT_THRESHOLD or (len(encoded) > COMPACT_CHAR_THRESHOLD and len(history) > 6)):
        plan = select_events_with_compaction(history, rendered_length=len(encoded))
        if plan['compacted_count'] > 0:
            recent = list(plan['recent_events'])
            latest_user = next((ev for ev in reversed(history) if ev.get('role') == 'user'), None)

            def render_compacted(items, truncate=False):
                head = []
                instr = plan['project_instructions']
                if instr:
                    if truncate and len(instr) > 2500:
                        instr = instr[:2500] + '\n[truncated]'
                    head.append(f"<project_instructions>\n{instr}\n</project_instructions>")
                head.append(plan['compacted_block'])
                body = render(items, truncate=truncate)
                return "\n".join([*head, body] if body else head)

            encoded = render_compacted(recent, truncate=False)
            if len(encoded) > 80000:
                encoded = render_compacted(recent, truncate=True)
                while len(encoded) > 80000 and len(recent) > 1:
                    drop = next((i for i, ev in enumerate(recent[:-1]) if ev is not latest_user), None)
                    if drop is None:
                        break
                    recent.pop(drop)
                    encoded = render_compacted(recent, truncate=True)
            if len(encoded) > 100000:
                raise ValueError('Context vượt giới hạn; thu nhỏ yêu cầu')
            return encoded
    if len(encoded) > 80000:
        items = list(selected)
        encoded = render(items, truncate=True)
        while len(encoded) > 80000 and len(items) > 1:
            items.pop(0)
            encoded = render(items, truncate=True)
    if len(encoded) > 100000:
        raise ValueError('Context vượt giới hạn; thu nhỏ yêu cầu')
    return encoded


class DemoProvider:
    """A deterministic smoke scenario, explicitly not a live Muse response."""
    def __init__(self, language='javascript'):
        examples = {
            'javascript': ('muse-agent-demo.js', 'console.log("Muse Agent demo: file + terminal OK");\n', 'node muse-agent-demo.js'),
            'python': ('muse-agent-demo.py', 'print("Muse Agent demo: file + terminal OK")\n', 'python muse-agent-demo.py'),
            'typescript': ('muse-agent-demo.ts', 'const message: string = "Muse Agent demo: file + terminal OK";\nconsole.log(message);\n', 'node --experimental-strip-types muse-agent-demo.ts'),
        }
        self.filename, self.content, self.command = examples[language]

    async def generate(self, history: list[dict], step: int) -> Action:
        await asyncio.sleep(0.15)
        results = [event["data"] for event in history if event["role"] == "tool"]
        if step > 0 and results and not results[-1].get("ok"):
            return Action(type="final", message="Demo đã dừng vì công cụ bị từ chối hoặc gặp lỗi. Không thực hiện thêm thay đổi.")
        if step == 0:
            return Action(type="tool", message="Demo: kiểm tra danh sách file.", tool="list_files", args={"path": "."})
        if step == 1:
            return Action(type="tool", message=f"Demo: tạo file {self.filename} để thử sửa code.", tool="write_file", args={"path": self.filename, "content": self.content, "expected_sha256": None})
        if step == 2:
            return Action(type="tool", message=f"Demo: chạy {self.filename} bằng runtime tương ứng.", tool="run_command", args={"command": self.command, "cwd": ".", "timeout_seconds": 30})
        return Action(type="final", message=f"Demo hoàn tất: đã tạo {self.filename} và chạy thành công. Đây là kịch bản kiểm thử cố định; hãy chuyển sang Browser để dùng Muse thật.")


class BrowserProvider:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.attachments = AttachmentStore(settings.data_dir)
        self.context = None
        self.page = None
        self.playwright = None
        self.lock = asyncio.Lock()
        self._open_lock = asyncio.Lock()
        self.busy = False
        self.cursor = 0
        self.bootstrap = True
        self.turns_in_thread = 0
        self.prompt_mode = None
        self.metrics = deque(maxlen=200)
        self._last_session_check: float = 0.0
        self._session_check_origin: str | None = None
        self._launched_headless: bool = False
        self.session_info: dict | None = None
        self.last_quota: dict | None = None

    async def open(self, target=None, force=False):
        async with self._open_lock:
            config = self.settings.browser
            if not config.url:
                raise ValueError("Chưa cấu hình URL Muse. Mở Cấu hình Muse trong extension.")
            if self.context:
                try:
                    _ = self.context.pages
                except Exception:
                    await self.close()
            if not self.context:
                if self.playwright:
                    pw, self.playwright = self.playwright, None
                    try:
                        await pw.stop()
                    except Exception:
                        pass
                from playwright.async_api import async_playwright
                self.playwright = await async_playwright().start()
                headless = bool(config.headless) or os.environ.get("MUSE_TEST_HEADLESS") == "1"
                try:
                    self.context = await self.playwright.chromium.launch_persistent_context(
                        str(self.settings.data_dir / "browser-profile"), headless=headless,
                        viewport={"width": 1280, "height": 820},
                        args=["--window-position=80,60", "--window-size=1280,820"],
                    )
                    self._launched_headless = headless
                except Exception as exc:
                    await self.playwright.stop()
                    self.playwright = None
                    detail = str(exc).lower()
                    if any(term in detail for term in ("singleton", "already in use", "profile is in use", "target page, context or browser has been closed")):
                        raise ValueError("Profile trình duyệt Muse đang bị tiến trình Chromium khác giữ. Hãy đóng cửa sổ Chromium cũ rồi bấm Mở Muse lại.") from exc
                    raise
                self.context.on("close", lambda *_: self._closed())
            if not self.page or self.page.is_closed():
                pages = [p for p in self.context.pages if not p.is_closed()]
                self.page = pages[0] if pages else await self.context.new_page()
            desired = target or config.url
            current = (self.page.url or "").strip()
            if force or not current or current == "about:blank" or (target and current != target):
                await self.page.goto(desired, wait_until="domcontentloaded", timeout=60000)
            await self._raise_window(force_toggle=False)
            if self._launched_headless:
                return {
                    "opened": True,
                    "headless": True,
                    "message": 'Chromium Muse đang chạy nền (Headless). Để mở cửa sổ đăng nhập lại, hãy bỏ chọn "Chạy nền (Headless)" trong Cấu hình rồi bấm Lưu.',
                }
            return {"opened": True, "message": "Đăng nhập Muse thủ công trong cửa sổ Chromium. Không đóng cửa sổ này khi chạy agent."}

    async def _raise_window(self, force_toggle: bool = False):
        if self._launched_headless or not self.page or self.page.is_closed():
            return
        if self.context:
            try:
                cdp = await self.context.new_cdp_session(self.page)
                try:
                    window = await cdp.send("Browser.getWindowForTarget")
                    win_id = window["windowId"]
                    bounds = {}
                    try:
                        res = await cdp.send("Browser.getWindowBounds", {"windowId": win_id})
                        if isinstance(res, dict) and isinstance(res.get("bounds"), dict):
                            bounds = res["bounds"]
                    except Exception:
                        pass
                    if force_toggle and sys.platform == "win32" and bounds.get("windowState") == "normal":
                        try:
                            await cdp.send("Browser.setWindowBounds", {"windowId": win_id, "bounds": {"windowState": "minimized"}})
                            await asyncio.sleep(0.08)
                        except Exception:
                            pass
                    await cdp.send("Browser.setWindowBounds", {"windowId": win_id, "bounds": {"windowState": "normal"}})
                    if (
                        (isinstance(bounds.get("left"), (int, float)) and bounds["left"] < -200)
                        or (isinstance(bounds.get("top"), (int, float)) and bounds["top"] < -200)
                        or (isinstance(bounds.get("width"), (int, float)) and bounds["width"] < 200)
                        or (isinstance(bounds.get("height"), (int, float)) and bounds["height"] < 200)
                    ):
                        await cdp.send("Browser.setWindowBounds", {"windowId": win_id, "bounds": {"left": 80, "top": 60, "width": 1280, "height": 820, "windowState": "normal"}})
                finally:
                    await cdp.detach()
            except Exception:
                pass
        try:
            await self.page.bring_to_front()
        except Exception:
            pass
        if hasattr(self.page, "evaluate"):
            try:
                await self.page.evaluate("() => { try { window.focus(); } catch {} }")
            except Exception:
                pass
        if sys.platform.startswith("linux") and os.environ.get("DISPLAY"):
            self._raise_linux_x11_window(str(self.settings.data_dir / "browser-profile"))

    @staticmethod
    def _raise_linux_x11_window(profile_dir: str):
        try:
            import ctypes
            needle = profile_dir.encode("utf-8", "ignore")
            dpy_name = (os.environ.get("DISPLAY") or ":0").encode()
            x11 = ctypes.CDLL("libX11.so.6")
            x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
            x11.XOpenDisplay.restype = ctypes.c_void_p
            x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
            x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
            x11.XDefaultRootWindow.restype = ctypes.c_ulong
            x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
            x11.XInternAtom.restype = ctypes.c_ulong
            x11.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]
            x11.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p)]
            x11.XMapRaised.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
            x11.XFlush.argtypes = [ctypes.c_void_p]

            class XCM(ctypes.Structure):
                _fields_ = [("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int), ("display", ctypes.c_void_p), ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong), ("format", ctypes.c_int), ("data", ctypes.c_long * 5)]

            x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.POINTER(XCM)]
            dpy = x11.XOpenDisplay(dpy_name)
            if not dpy:
                return
            try:
                root = x11.XDefaultRootWindow(dpy)
                wm_class = x11.XInternAtom(dpy, b"WM_CLASS", 1)
                net_active = x11.XInternAtom(dpy, b"_NET_ACTIVE_WINDOW", 0)

                def walk(win, depth=0):
                    if depth > 3:
                        return None
                    at, af, ni, ba, pr = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong(), ctypes.c_void_p()
                    if wm_class and x11.XGetWindowProperty(dpy, win, wm_class, 0, 128, 0, 0, ctypes.byref(at), ctypes.byref(af), ctypes.byref(ni), ctypes.byref(ba), ctypes.byref(pr)) == 0 and pr.value and ni.value:
                        if needle in ctypes.string_at(pr.value, ni.value):
                            return win
                    rr, prt, ch, n = ctypes.c_ulong(), ctypes.c_ulong(), ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()
                    if x11.XQueryTree(dpy, win, ctypes.byref(rr), ctypes.byref(prt), ctypes.byref(ch), ctypes.byref(n)):
                        for i in range(n.value):
                            found = walk(ch[i], depth + 1)
                            if found:
                                return found
                    return None

                target = walk(root)
                if target:
                    x11.XMapRaised(dpy, target)
                    ev = XCM(type=33, window=target, message_type=net_active, format=32)
                    ev.data[0] = 2
                    x11.XSendEvent(dpy, root, 0, (1 << 20) | (1 << 19), ctypes.byref(ev))
                    x11.XFlush(dpy)
            finally:
                x11.XCloseDisplay(dpy)
        except Exception:
            pass

    async def focus(self):
        if self._launched_headless:
            return {
                "opened": bool(self.context),
                "focused": False,
                "headless": True,
                "message": 'Muse đang chạy nền (Headless). Bỏ chọn "Chạy nền (Headless)" trong Cấu hình và bấm Lưu để hiện cửa sổ trình duyệt.',
            }
        if self.page and not self.page.is_closed():
            await self._raise_window(force_toggle=True)
            return {"opened": True, "focused": True, "message": "Đã đưa cửa sổ trình duyệt Muse lên trên."}
        if self.busy:
            raise ValueError("Browser đang chạy tác vụ nhưng không có cửa sổ mở để hiển thị.")
        res = await self.open()
        return {**res, "focused": True}

    def _closed(self):
        self.context = None
        self.page = None
        self._launched_headless = False
        self._last_session_check = 0.0
        self._session_check_origin = None
        self.session_info = None
        self.last_quota = None
        self.turns_in_thread = 0

    async def begin_run(self, session=None):
        if self.busy:
            raise ValueError("Muse đang xử lý một tác vụ khác. Chờ tác vụ đó hoàn tất.")
        if not self.settings.browser.response_selector:
            raise ValueError("Cần cấu hình CSS selector chỉ chọn các câu trả lời của Muse trước khi chạy Browser.")
        self.busy = True
        try:
            saved = (session or {}).get('browser_url')
            base = urlparse(self.settings.browser.url)
            usable = saved and urlparse(saved).netloc == base.netloc and urlparse(saved).scheme == base.scheme and saved != self.settings.browser.url
            target = saved if usable else self.settings.browser.url
            had_page = self.page and not self.page.is_closed()
            await self.open(target, force=bool(had_page and not usable))
            usable = usable and self.page.url == saved
            self.cursor = (session or {}).get('context_cursor', 0) if usable else 0
            self.bootstrap = not usable
            if not usable:
                self.turns_in_thread = 0
            self.prompt_mode = ((session or {}).get('prompt_mode') or 'chat') if usable else None
            try:
                await self.check_session(wake_vm=True, force=False)
            except ValueError:
                raise
            except Exception:
                pass
        except BaseException:
            self.busy = False
            raise

    async def end_run(self, cancelled=False):
        try:
            if cancelled and self.page and not self.page.is_closed():
                await self.page.close()
        except Exception:
            pass
        finally:
            if cancelled:
                self.page = None
            self.busy = False

    async def probe(self):
        if self.busy:
            raise ValueError("Không kiểm tra selector trong lúc agent đang chạy")
        await self.open()
        config = self.settings.browser
        result = {}
        for name in ("input_selector", "send_selector", "response_selector", "stop_selector"):
            selector = getattr(config, name)
            result[name] = await self.page.locator(selector).count() if selector else None
        return {"counts": result, "message": "input/send cần chọn đúng một phần tử đang dùng; response chỉ chọn câu trả lời của Muse. 0 response trước lần chat đầu có thể là bình thường."}

    async def check_session(self, wake_vm: bool = True, *, force: bool = False, progress=None) -> dict:
        """Check Muse /api/session and optionally wake cloud VM from inside the open page without exporting cookies."""
        if not self.page or self.page.is_closed() or not hasattr(self.page, "evaluate"):
            return {"supported": False, "ok": False, "reason": "no_page"}
        url = (self.page.url or "").strip()
        if not url.startswith(("http://", "https://")):
            return {"supported": False, "ok": False, "reason": "unsupported_url"}
        parsed_url = urlparse(url)
        origin = f"{parsed_url.scheme}://{parsed_url.netloc}"
        if (
            not force
            and self.session_info
            and self._session_check_origin == origin
            and (time.monotonic() - self._last_session_check) < 300
        ):
            if self.session_info.get("supported") and self.session_info.get("ok") and self.session_info.get("vm_state") == "RUNNING":
                return dict(self.session_info)
            if self.session_info.get("supported") is False:
                return dict(self.session_info)
        result = await self.page.evaluate(
            """async (wakeVm) => {
              const fetchJson = async (target, init, ms) => {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), ms);
                try {
                  const res = await fetch(target, { ...init, credentials: 'include', signal: ctrl.signal });
                  let data = null;
                  try { data = await res.json(); } catch {}
                  return { status: res.status, ok: res.ok, data };
                } finally {
                  clearTimeout(timer);
                }
              };
              try {
                const s = await fetchJson('/api/session', { method: 'GET', headers: { Accept: 'application/json' } }, 6000);
                if (s.status === 401) {
                  return { supported: true, ok: false, auth_required: true, status_code: 401 };
                }
                if (!s.ok || !s.data || typeof s.data !== 'object' || !('status' in s.data)) {
                  return { supported: false, ok: true, status_code: s.status };
                }
                const st = s.data.status;
                const vmId = s.data.vm_id ?? null;
                const vmState = s.data.vm_state ?? null;
                let wakeRequested = false;
                if (wakeVm && st === 'assigned' && vmId && vmState && vmState !== 'RUNNING' && vmState !== 'DISABLED') {
                  try {
                    const cid = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now());
                    const w = await fetchJson('/api/hatch/vm/wake', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ vm_id: vmId, retry_count: 0, connect_attempt_id: cid }),
                    }, 5000);
                    wakeRequested = Boolean(w.ok);
                  } catch {}
                }
                return {
                  supported: true,
                  ok: st === 'assigned',
                  auth_required: false,
                  status: st,
                  vm_id: vmId,
                  vm_state: vmState,
                  wake_requested: wakeRequested,
                  checked_at: Math.floor(Date.now() / 1000),
                };
              } catch (err) {
                return { supported: false, ok: true, error: String(err) };
              }
            }""",
            bool(wake_vm),
        )
        if not isinstance(result, dict):
            return {"supported": False, "ok": True}
        self.session_info = result
        self._last_session_check = time.monotonic()
        self._session_check_origin = origin
        if result.get("auth_required"):
            if progress:
                progress({"type": "state", "state": "login_required"})
            raise ValueError("Phiên đăng nhập Muse đã hết hạn (HTTP 401). Mở trình duyệt Muse để đăng nhập lại.")
        if result.get("wake_requested") and progress:
            progress({"type": "state", "state": "vm_waking", "message": "Cloud VM Muse đang ngủ; đã gửi lệnh đánh thức…"})
        return result

    async def _dismiss_blocking_dialog(self) -> bool:
        """Close non-login modal dialogs that may block the composer."""
        try:
            return bool(
                await self.page.evaluate(
                    """() => {
                      const isVis = el => {
                        if (!el || el.hidden) return false;
                        const st = getComputedStyle(el);
                        if (st.display === 'none' || st.visibility === 'hidden') return false;
                        return el.getClientRects().length > 0;
                      };
                      const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter(isVis);
                      for (const d of dialogs) {
                        const txt = (d.innerText || '').slice(0, 1200);
                        if (/\\b(log in|sign in|create an account|use another account)\\b|đăng nhập|登录/i.test(txt)) {
                          return false;
                        }
                        const btn = d.querySelector('button[aria-label*="close" i], button[aria-label*="đóng" i], button[aria-label*="dismiss" i], button[data-dismiss]');
                        if (btn && isVis(btn)) {
                          btn.click();
                          return true;
                        }
                      }
                      return false;
                    }"""
                )
            )
        except Exception:
            return False

    async def _wait_page_ready(self, input_selector: str, progress, timeout: float = 15.0) -> None:
        """Fail fast on login walls / Connecting... / hydration delays before waiting for input."""
        deadline = time.monotonic() + timeout
        woke_once = False
        noted_hydrating = False
        last_state = ""
        while time.monotonic() < deadline:
            try:
                state = await self.page.evaluate(
                    """(sel) => {
                      const isVis = el => {
                        if (!el || el.hidden) return false;
                        const st = getComputedStyle(el);
                        if (st.display === 'none' || st.visibility === 'hidden') return false;
                        return el.getClientRects().length > 0;
                      };
                      const hyd = document.querySelector('[data-hatch-shell-hydration-state]');
                      if (hyd && hyd.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') {
                        return 'hydrating';
                      }
                      const inputs = [...document.querySelectorAll(sel)].filter(isVis);
                      if (inputs.length === 0 && document.readyState === 'complete') {
                        const txt = (document.body ? (document.body.innerText || '') : '').slice(0, 1500);
                        if (/\\b(log in|sign in|create an account|use another account)\\b|đăng nhập|登录/i.test(txt)) {
                          return 'login_required';
                        }
                      }
                      for (const el of document.querySelectorAll('span, div, p, button')) {
                        if (el.children.length > 0 || !isVis(el)) continue;
                        if (el.closest('pre, code, textarea, [data-message-role="user"], [data-message-role="assistant"]')) continue;
                        const t = (el.textContent || '').trim();
                        if (t && t.length <= 40 && /^connecting\\.{0,3}$/i.test(t)) {
                          return 'connecting';
                        }
                      }
                      if (inputs.length > 0 && !inputs[0].disabled) {
                        return 'ready';
                      }
                      return 'waiting';
                    }""",
                    input_selector,
                )
            except Exception as exc:
                if any(t in str(exc).lower() for t in ("context was destroyed", "navigation")):
                    await asyncio.sleep(0.1)
                    continue
                return
            last_state = state or ""
            if state == "ready":
                return
            if state == "login_required":
                if progress:
                    progress({"type": "state", "state": "login_required"})
                raise ValueError("Muse đang yêu cầu đăng nhập. Mở trình duyệt Muse để đăng nhập lại.")
            if state == "connecting":
                if not woke_once:
                    woke_once = True
                    if progress:
                        progress({"type": "state", "state": "vm_waking", "message": "Muse đang kết nối Cloud VM (Connecting...)…"})
                    try:
                        await self.check_session(wake_vm=True, force=True, progress=progress)
                    except ValueError:
                        raise
                    except Exception:
                        pass
                await asyncio.sleep(0.15)
                continue
            if state == "hydrating":
                if not noted_hydrating:
                    noted_hydrating = True
                    if progress:
                        progress({"type": "status", "message": "Đang chờ trang Muse khởi tạo xong…"})
                await asyncio.sleep(0.1)
                continue
            await asyncio.sleep(0.1)
        if last_state == "connecting":
            raise ValueError("Muse đang bị treo ở trạng thái Connecting... (Cloud VM chưa sẵn sàng). Kiểm tra cửa sổ Muse hoặc thử lại sau giây lát.")

    async def _attach_files_to_composer(self, file_paths: list[str]) -> None:
        if not file_paths:
            return
        input_selector = self.settings.browser.input_selector
        prep = await self.page.evaluate(_COMPOSER_ATTACH_SCAN_JS, {"sel": input_selector, "mode": "prepare"})
        if not isinstance(prep, dict) or not prep.get("found"):
            raise ValueError('Không tìm thấy ô tải tệp (<input type="file">) trong khung nhập Muse để đính kèm ảnh.')
        try:
            file_input = self.page.locator('input[type="file"][data-bridge-file-input="1"]').first
            await file_input.set_input_files(file_paths)
            expected = len(file_paths)
            deadline = time.monotonic() + 10.0
            last_chips = 0
            stable_since = time.monotonic()
            while time.monotonic() < deadline:
                state = await self.page.evaluate(_COMPOSER_ATTACH_SCAN_JS, {"sel": input_selector, "mode": "poll"})
                if state['chips'] >= expected:
                    break
                if not state['isMuseComposer'] and state['inputCount'] >= expected:
                    await asyncio.sleep(0.15)
                    break
                if state['chips'] != last_chips:
                    last_chips = state['chips']
                    stable_since = time.monotonic()
                elif state['chips'] > 0 and time.monotonic() - stable_since >= 1.5:
                    break
                await asyncio.sleep(0.12)
        finally:
            try:
                await self.page.evaluate(
                    """() => {
                      for (const el of document.querySelectorAll('input[type="file"][data-bridge-file-input="1"]')) {
                        el.removeAttribute('data-bridge-file-input');
                      }
                    }"""
                )
            except Exception:
                pass

    async def _prepare_and_submit_prompt(self, prompt: str, attachment_paths: list[str] | None = None, progress=None):
        config = self.settings.browser
        await self._wait_page_ready(config.input_selector, progress or (lambda _: None), timeout=min(15.0, float(config.timeout_seconds)))
        inputs = self.page.locator(config.input_selector)
        try:
            await inputs.first.wait_for(state='visible', timeout=45000)
        except Exception as exc:
            if progress:
                progress({'type': 'state', 'state': 'login_required'})
            if self._launched_headless:
                raise ValueError('Chưa thấy ô nhập Muse (đang chạy Headless). Bỏ chọn "Chạy nền (Headless)" trong Cấu hình → Lưu cấu hình → Mở trình duyệt để đăng nhập lại.') from exc
            raise ValueError('Chưa thấy ô nhập Muse. Kiểm tra đăng nhập/URL/selector.') from exc
        visible = [inputs.nth(i) for i in range(await inputs.count()) if await inputs.nth(i).is_visible()]
        if len(visible) != 1:
            raise ValueError('Ô nhập Muse cần khớp đúng một phần tử hiển thị')

        before_user_count = await self.page.locator('[data-message-role="user"]').count()
        # Tag existing bodies locally; never mistake an old identical reply for a new message.
        await self.page.locator(config.response_selector).evaluate_all("els => els.forEach(e => {e.dataset.bridgeSeen='1'; e.dataset.bridgeSeenId=e.closest('[data-message-role=assistant]')?.getAttribute('data-message-id') || '';})")
        await self.page.evaluate("""() => {
          if (!window.__bridgeObserver) {
            window.__bridgeRevision=0;
            window.__bridgeObserver=new MutationObserver(()=>window.__bridgeRevision++);
            window.__bridgeObserver.observe(document.body,{subtree:true,childList:true,characterData:true});
          }
        }""")
        await self._dismiss_blocking_dialog()
        if attachment_paths:
            await self._attach_files_to_composer(attachment_paths)
        await self._fill_composer(visible[0], prompt)
        if progress:
            progress({'type': 'state', 'state': 'sending'})
        try:
            if config.send_selector:
                send_btn = self.page.locator(config.send_selector).first
                enable_deadline = time.monotonic() + (10.0 if attachment_paths else 2.0)
                while time.monotonic() < enable_deadline:
                    try:
                        if not await send_btn.is_disabled():
                            break
                    except Exception:
                        break
                    await asyncio.sleep(0.05)
                await self.page.locator(config.send_selector).click(timeout=15000)
            else:
                await visible[0].press('Enter')
        except Exception as exc:
            raise DeliveryUnknown('Không rõ Muse đã nhận lần gửi này chưa. Không tự bấm Gửi lại; kiểm tra trình duyệt.') from exc
        return visible[0], before_user_count

    async def _fill_composer(self, locator, prompt: str) -> None:
        """Fill prompt via Playwright and fall back to React prototype value setter for input/textarea elements."""
        await locator.fill(prompt, timeout=15000)
        try:
            needs_fallback = await locator.evaluate(
                """(el, expectedLen) => {
                  const isFormValue = (el instanceof HTMLTextAreaElement) || (el instanceof HTMLInputElement);
                  if (!isFormValue) return false;
                  return (el.value || '').length !== expectedLen;
                }""",
                len(prompt),
            )
        except Exception:
            needs_fallback = False
        if needs_fallback:
            await locator.evaluate(
                """(el, text) => {
                  el.focus();
                  const proto = (el instanceof HTMLInputElement) ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
                  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                  if (desc && typeof desc.set === 'function') desc.set.call(el, text);
                  else el.value = text;
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  el.dispatchEvent(new Event('change', { bubbles: true }));
                }""",
                prompt,
            )

    async def wake_session(self) -> dict:
        """Open warm browser page if needed and check/wake Muse session under busy guard."""
        if self.busy:
            raise ValueError("Browser đang chạy tác vụ")
        self.busy = True
        try:
            await self.open()
            return await self.check_session(wake_vm=True, force=True)
        finally:
            self.busy = False

    async def read_quota(self) -> dict:
        """Read Muse Settings -> Usage from the warm browser tab and close the dialog cleanly."""
        if self.busy:
            raise ValueError("Không kiểm tra hạn mức trong lúc agent đang chạy")
        self.busy = True
        try:
            await self.open()
            await self._wait_page_ready(self.settings.browser.input_selector, lambda _: None, timeout=10.0)
            await self._dismiss_blocking_dialog()
            try:
                # 1. Click dock Settings trigger using real mouse coordinates (Radix UI requires pointerdown)
                dock_deadline = time.monotonic() + 6.0
                clicked_dock = False
                while time.monotonic() < dock_deadline:
                    pt = await self.page.evaluate(
                        """() => {
                          const vis = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
                          const labels = ['Settings', '設定', '设置', 'Cài đặt'];
                          const b = [...document.querySelectorAll('[data-testid="hatch-dock-more"]')].find(vis)
                            || [...document.querySelectorAll('button,[role=button]')].find(e => vis(e) && labels.includes((e.getAttribute('aria-label') || '').trim()));
                          if (!b) return null;
                          b.scrollIntoView({ block: 'center', inline: 'nearest' });
                          const r = b.getBoundingClientRect();
                          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                        }"""
                    )
                    if isinstance(pt, dict) and (pt.get("x", 0) > 0 or pt.get("y", 0) > 0):
                        await self.page.mouse.click(pt["x"], pt["y"])
                        clicked_dock = True
                        break
                    await asyncio.sleep(0.15)

                # 2. Click Settings menu item (or detect dialog already opened / fallback to Ctrl+, shortcut)
                menu_deadline = time.monotonic() + 6.0
                opened_settings = False
                tried_shortcut = False
                while time.monotonic() < menu_deadline:
                    dialog_ready = bool(
                        await self.page.evaluate(
                            """() => {
                              const vis = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
                              const d = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].find(vis);
                              return d ? ((d.innerText || '').trim().length > 0) : false;
                            }"""
                        )
                    )
                    if dialog_ready:
                        opened_settings = True
                        break
                    pt = await self.page.evaluate(
                        """() => {
                          const vis = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
                          const labels = ['Settings', '設定', '设置', 'Cài đặt'];
                          const exact = e => labels.includes((e.textContent || '').trim());
                          const starts = e => {
                            const t = (e.textContent || '').trim();
                            return labels.some(l => t === l || t.startsWith(l + ' ') || t.startsWith(l + '\\n') || t.startsWith(l + 'Ctrl') || t.startsWith(l + '⌘'));
                          };
                          const b = [...document.querySelectorAll('[role=menuitem]')].find(e => vis(e) && (exact(e) || starts(e) || [...e.querySelectorAll('span,div')].some(exact)))
                            || [...document.querySelectorAll('[role=menu] button,[role=menu] a,[role=menu] span,[role=menu] div')].find(e => vis(e) && (exact(e) || starts(e)));
                          if (!b) return null;
                          const r = b.getBoundingClientRect();
                          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                        }"""
                    )
                    if isinstance(pt, dict) and (pt.get("x", 0) > 0 or pt.get("y", 0) > 0):
                        await self.page.mouse.click(pt["x"], pt["y"])
                        opened_settings = True
                        break
                    if not tried_shortcut and time.monotonic() > menu_deadline - 3.2:
                        tried_shortcut = True
                        try:
                            await self.page.keyboard.press("Control+,")
                        except Exception:
                            pass
                    await asyncio.sleep(0.15)
                if not opened_settings:
                    raise ValueError("Không thấy mục Settings trong menu Muse." if clicked_dock else "Không tìm thấy nút mở Settings trên trang Muse.")

                # 3. Poll dialog text and parse quota
                poll_deadline = time.monotonic() + 10.0
                while time.monotonic() < poll_deadline:
                    dialog_text = await self.page.evaluate(
                        """() => {
                          const vis = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
                          const d = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].find(vis);
                          return d ? (d.innerText || '') : '';
                        }"""
                    )
                    parsed = parse_quota_text(dialog_text or "")
                    if parsed.get("found"):
                        result = {**parsed, "checked_at": int(time.time())}
                        self.last_quota = result
                        return result
                    await asyncio.sleep(0.2)
                raise ValueError("Không đọc được bảng hạn mức Muse (Settings → Usage). Đảm bảo đã đăng nhập Muse.")
            finally:
                for _ in range(2):
                    try:
                        await self.page.keyboard.press("Escape")
                    except Exception:
                        pass
                    await asyncio.sleep(0.08)
                await self._dismiss_blocking_dialog()
        finally:
            self.busy = False

    async def generate(self, history: list[dict], step: int, request_id=None, progress=None, mode: str = 'agent', attached_images=None) -> Action:
        request_id = request_id or uuid.uuid4().hex[:12]
        progress = progress or (lambda event: None)
        async with self.lock:
            config = self.settings.browser
            if not self.page or self.page.is_closed():
                raise ValueError('Cửa sổ Muse đã đóng; mở lại để kiểm tra trước khi tạo tác vụ mới')
            payload = context_payload(history, self.cursor, self.bootstrap)
            active_mode = mode if mode in MODE_RANK else 'agent'
            if self.bootstrap:
                prefix = build_system_prompt(active_mode)
            else:
                prev_mode = self.prompt_mode or 'agent'
                upgrade = build_mode_upgrade_prompt(prev_mode, active_mode)
                if upgrade:
                    prefix = upgrade + '\nContinue the task using the current request_id.'
                elif active_mode == 'chat':
                    prefix = 'Continue in chat mode (read-only). If you need read-only tools, end with one fenced ```json action using the current request_id; otherwise reply directly in Vietnamese markdown.'
                else:
                    prefix = f'Continue the task in {active_mode} mode. Write 1-3 brief lines of reasoning if helpful, then end with one fenced ```json (or ````muse_action for large edits) action using the current request_id. When done, return {{"protocol_version":2,"request_id":"{request_id}","type":"final","message":"..."}} immediately; do not repeat redundant read-only checks.'
            try:
                interval = max(4, int(os.environ.get('MUSE_AUTO_COMPACT_TURNS', AUTO_COMPACT_TURNS) or AUTO_COMPACT_TURNS))
            except (TypeError, ValueError):
                interval = AUTO_COMPACT_TURNS
            if (not self.bootstrap and self.turns_in_thread > 0 and self.turns_in_thread % interval == 0
                    and len(history) > COMPACT_EVENT_THRESHOLD):
                older = history[:max(1, len(history) - KEEP_RECENT_EVENTS)]
                payload = f"<memory_refresh>\n{compact_events(older, len(history))}\n</memory_refresh>\n{payload}"
                progress({'type': 'status', 'message': 'Đã tự động nén và làm mới ngữ cảnh phiên dài.'})
            prompt = f"{prefix}\nrequest_id: {request_id}\n{payload}"
            repair_hint = ''
            for attempt in range(2):
                if attempt:
                    reason_line = f"Reason: {repair_hint}\n" if repair_hint else ""
                    prompt = ('Format repair ONLY: the previous reply was rejected and NO tool was executed.\n'
                              + reason_line
                              + 'Return ONE fenced ```json (or ````muse_action) object with protocol_version 2, request_id ' + request_id
                              + ', and type "tool", "tools", or "final" (use "type":"final" if you are done). Fix the reason above using strict tool arguments and valid escaped JSON.')
                marker = '[bridge_delivery:' + request_id + ':' + str(attempt) + ']'
                attachment_paths = self.attachments.resolve_ids(attached_images) if (attempt == 0 and attached_images) else []
                text, metric = await self.exchange(prompt + '\n' + marker, marker, request_id, progress, mode=active_mode, attachment_paths=attachment_paths)
                if attempt == 0 and attached_images:
                    self.attachments.remove_ids(attached_images)
                dom_thought = metric.pop('thought', '')
                full_text = metric.pop('full_text', '')
                self.metrics.append(metric)
                progress({'type': 'telemetry', **metric})
                try:
                    action = parse_action(text, request_id)
                    thought = (dom_thought or extract_thought(text, request_id) or '').strip()[:4000]
                    if thought:
                        progress({'type': 'thought', 'text': thought})
                    self.cursor = history[-1].get('id', len(history)) if history else 0
                    self.turns_in_thread = 1 if self.bootstrap else self.turns_in_thread + 1
                    self.bootstrap = False
                    if self.prompt_mode is None or MODE_RANK[active_mode] > MODE_RANK.get(self.prompt_mode, -1):
                        self.prompt_mode = active_mode
                    return action
                except ValueError as exc:
                    repair_hint = format_repair_hint(exc)
                    plain = (full_text or text).strip()
                    if plain and not looks_like_protocol_attempt(plain):
                        service_issue = detect_muse_service_issue(plain)
                        if service_issue:
                            issue_kind, issue_msg = service_issue
                            if issue_kind == 'quota_exceeded':
                                progress({'type': 'state', 'state': 'quota_exceeded', 'message': issue_msg})
                            else:
                                progress({'type': 'status', 'message': issue_msg})
                            raise ValueError(issue_msg) from exc
                    if active_mode == 'chat' and plain and not looks_like_protocol_attempt(plain):
                        self.cursor = history[-1].get('id', len(history)) if history else 0
                        self.turns_in_thread = 1 if self.bootstrap else self.turns_in_thread + 1
                        self.bootstrap = False
                        if self.prompt_mode is None:
                            self.prompt_mode = active_mode
                        return Action(type='final', message=plain[:12000], request_id=request_id)
                    if attempt:
                        raise BrowserReplyError(text)
                    progress({'type': 'status', 'message': 'JSON chưa hợp lệ; yêu cầu sửa định dạng một lần, chưa chạy công cụ.'})
            raise AssertionError('unreachable')

    async def exchange(self, prompt, marker, request_id, progress, mode: str = 'agent', attachment_paths: list[str] | None = None):
        config = self.settings.browser
        started = time.monotonic()
        input_locator, _ = await self._prepare_and_submit_prompt(prompt, attachment_paths, progress=progress)
        # Visible user-message acknowledgment ties delivery to this precise request.
        ack_deadline = time.monotonic() + min(20, config.timeout_seconds)
        ack = False
        last_stuck_check = 0.0
        while time.monotonic() < ack_deadline:
            try:
                ack = await self.page.locator('[data-message-role="user"]').filter(has_text=marker).count() > 0
                if ack:
                    break
                now_ack = time.monotonic()
                if now_ack - started >= 10.0 and now_ack - last_stuck_check >= 1.0:
                    last_stuck_check = now_ack
                    stuck = await self.page.evaluate(
                        """() => {
                          const vis = e => {
                            if (!e || e.hidden) return false;
                            const st = getComputedStyle(e);
                            if (st.display === 'none' || st.visibility === 'hidden') return false;
                            const r = e.getBoundingClientRect();
                            return r.width > 0 || r.height > 0;
                          };
                          for (const el of document.querySelectorAll('span, div, p, button')) {
                            if (el.children.length > 0 || !vis(el)) continue;
                            if (el.closest('pre, code, textarea, [data-message-role="user"], [data-message-role="assistant"]')) continue;
                            const t = (el.textContent || '').trim();
                            if (!t || t.length > 60) continue;
                            if (/^still sending\\b/i.test(t) || (t.length <= 40 && /^connecting\\.{0,3}$/i.test(t))) return true;
                          }
                          return false;
                        }"""
                    )
                    if stuck:
                        raise DeliveryUnknown('Muse đang bị kẹt ở trạng thái "Still sending" / "Connecting..." (Cloud VM chưa phản hồi). Kiểm tra hội thoại; không tự gửi lại.')
            except DeliveryUnknown:
                raise
            except Exception as exc:
                if not any(t in str(exc).lower() for t in ('context was destroyed', 'navigation')):
                    raise DeliveryUnknown('Mất ngữ cảnh trang Muse sau khi gửi; không tự gửi lại.') from exc
            await asyncio.sleep(.08)
        if not ack:
            try:
                unsent_len = int(await input_locator.evaluate("el => (el.value || '').length") or 0)
            except Exception:
                unsent_len = 0
            detail = f' (ô nhập vẫn còn {unsent_len} ký tự chưa gửi đi)' if unsent_len > 0 else ''
            raise DeliveryUnknown(f'Không thấy xác nhận prompt trong hội thoại Muse{detail}. Trạng thái gửi chưa rõ; không tự gửi lại.')
        acknowledged = time.monotonic()
        progress({'type': 'state', 'state': 'generating'})
        deadline = started + config.timeout_seconds
        previous, changed_at, last_progress, revision = '', time.monotonic(), 0, -1
        text = ''
        full_text = ''
        thought_text = ''
        valid = False
        snapshot = {'texts': [], 'hasStop': False, 'revision': -1}
        last_snapshot = 0
        while time.monotonic() < deadline:
            try:
                observed = await self.page.evaluate('window.__bridgeRevision')
                if observed != revision or time.monotonic()-last_snapshot >= .35:
                    snapshot = await self.page.evaluate(_SNAPSHOT_JS, [config.response_selector, request_id, mode, config.stop_selector])
                    last_snapshot = time.monotonic()
                revision = observed
            except Exception as exc:
                if any(t in str(exc).lower() for t in ('context was destroyed', 'navigation')):
                    await asyncio.sleep(.15)
                    continue
                raise DeliveryUnknown('Mất kết nối trang Muse khi đang chờ câu trả lời; không tự gửi lại.') from exc
            # Observer filters redundant reads; polling still catches missed mutations/visibility changes.
            candidates = snapshot['texts']
            matching = [item for item in candidates if request_id in item['text']]
            picked = matching[-1] if matching else (candidates[-1] if candidates else None)
            text = picked['text'] if picked else ''
            full_text = (picked.get('full_text') or text) if picked else ''
            thought_text = (picked.get('thought') or '').strip() if picked else ''
            if text != previous:
                previous, changed_at = text, time.monotonic()
                valid = False
                try:
                    parse_action(text, request_id)
                    valid = True
                except ValueError:
                    pass
                if time.monotonic()-last_progress >= .1:
                    preview = extract_partial_final_message(text)
                    if not preview and mode == 'chat' and full_text and not looks_like_protocol_attempt(full_text) and not full_text.lstrip().startswith(('{', '```json', '```muse_action', '````muse_action')):
                        preview = full_text[:12000]
                    progress({'type': 'progress', 'characters': len(text), 'request_id': request_id,
                              **({'preview': preview} if preview else {})})
                    last_progress = time.monotonic()
            stopped = not snapshot.get('hasStop', False) if config.stop_selector else True
            chat_plain_ready = (
                mode == 'chat' and bool(full_text.strip()) and not looks_like_protocol_attempt(full_text)
                and bool(config.stop_selector) and stopped
            )
            if valid and config.stop_selector:
                settle = .25
            elif chat_plain_ready:
                settle = .35
            else:
                settle = max(4, config.stable_seconds)
            if not text and snapshot.get('pageIssue') in {'still_sending', 'connecting'} and time.monotonic() - acknowledged >= 12.0:
                raise DeliveryUnknown('Muse đang bị kẹt ở trạng thái "Still sending" / "Connecting..." (Cloud VM phản hồi chậm hoặc mất kết nối). Kiểm tra hội thoại; không tự gửi lại.')
            if text.strip() and stopped and time.monotonic()-changed_at >= settle:
                completed = time.monotonic()
                received_text = full_text or text
                est_prompt = estimate_tokens(prompt)
                est_completion = estimate_tokens(received_text)
                return text, {'request_id': request_id, 'sent_characters': len(prompt),
                              'received_characters': len(received_text),
                              'est_prompt_tokens': est_prompt,
                              'est_completion_tokens': est_completion,
                              'est_total_tokens': est_prompt + est_completion,
                              'submit_ack_ms': round((acknowledged-started)*1000),
                              'model_ms': round((changed_at-acknowledged)*1000),
                              'settle_ms': round((completed-changed_at)*1000),
                              'total_ms': round((completed-started)*1000),
                              'assistant_message_id': picked.get('id') if picked else None,
                              'full_text': full_text,
                              **({'thought': thought_text[:4000]} if thought_text else {})}
            await asyncio.sleep(.08 if revision else .15)
        raise DeliveryUnknown('Muse đã nhận prompt nhưng chưa có câu trả lời hoàn chỉnh. Kiểm tra hội thoại; không tự gửi lại.')

    async def chat_complete(self, prompt: str, attachment_paths: list[str] | None = None, on_delta=None) -> dict:
        if self.busy:
            raise ValueError("Muse đang xử lý một tác vụ khác. Chờ tác vụ đó hoàn tất.")
        config = self.settings.browser
        if not config.response_selector:
            raise ValueError("Cần cấu hình CSS selector chỉ chọn các câu trả lời của Muse trước khi chạy Browser.")
        paths = attachment_paths or []
        self.busy = True
        try:
            async with self.lock:
                reuse_clean = False
                if self.page and not self.page.is_closed():
                    try:
                        current_url = (self.page.url or "").strip()
                        user_count = await self.page.locator('[data-message-role="user"]').count()
                        reuse_clean = current_url == config.url and user_count == 0
                    except Exception:
                        reuse_clean = False
                await self.open(config.url, force=not reuse_clean)
                started = time.monotonic()
                _, before_user_count = await self._prepare_and_submit_prompt(prompt, paths, progress=None)

                ack_deadline = time.monotonic() + min(20, config.timeout_seconds)
                ack = False
                while time.monotonic() < ack_deadline:
                    try:
                        if await self.page.locator('[data-message-role="user"]').count() > before_user_count:
                            ack = True
                            break
                    except Exception as exc:
                        if not any(t in str(exc).lower() for t in ('context was destroyed', 'navigation')):
                            raise DeliveryUnknown('Mất ngữ cảnh trang Muse sau khi gửi.') from exc
                    await asyncio.sleep(0.08)
                if not ack:
                    raise DeliveryUnknown('Không thấy xác nhận prompt trong hội thoại Muse.')

                acknowledged = time.monotonic()

                async def emit_delta(delta: str):
                    if not delta or not on_delta:
                        return
                    res = on_delta(delta)
                    if asyncio.iscoroutine(res):
                        await res

                deadline = started + config.timeout_seconds
                previous = ''
                emitted = ''
                changed_at = time.monotonic()
                revision = -1
                last_snapshot = 0.0
                snapshot = {'texts': [], 'hasStop': False}
                while time.monotonic() < deadline:
                    try:
                        observed = await self.page.evaluate('window.__bridgeRevision')
                        if observed != revision or time.monotonic() - last_snapshot >= 0.25:
                            snapshot = await self.page.evaluate(_SNAPSHOT_JS, [config.response_selector, '', 'chat', config.stop_selector])
                            last_snapshot = time.monotonic()
                        revision = observed
                    except Exception as exc:
                        if any(t in str(exc).lower() for t in ('context was destroyed', 'navigation')):
                            await asyncio.sleep(0.15)
                            continue
                        raise DeliveryUnknown('Mất kết nối trang Muse khi đang chờ câu trả lời.') from exc

                    candidates = snapshot.get('texts') or []
                    picked = candidates[-1] if candidates else None
                    full_text = (picked.get('full_text') or picked.get('text') or '') if picked else ''

                    if full_text != previous:
                        previous, changed_at = full_text, time.monotonic()
                        if full_text.startswith(emitted) and len(full_text) > len(emitted):
                            delta = full_text[len(emitted):]
                            emitted = full_text
                            await emit_delta(delta)

                    stopped = not snapshot.get('hasStop', False) if config.stop_selector else True
                    settle = 0.35 if config.stop_selector else max(2, config.stable_seconds)
                    if not full_text and snapshot.get('pageIssue') in {'still_sending', 'connecting'} and time.monotonic() - acknowledged >= 12.0:
                        raise DeliveryUnknown('Muse đang bị kẹt ở trạng thái "Still sending" / "Connecting..." (Cloud VM phản hồi chậm hoặc mất kết nối).')
                    if full_text.strip() and stopped and time.monotonic() - changed_at >= settle:
                        issue = detect_muse_service_issue(full_text)
                        if issue:
                            raise ValueError(issue[1])
                        if full_text.startswith(emitted) and len(full_text) > len(emitted):
                            await emit_delta(full_text[len(emitted):])
                        elif not emitted and full_text:
                            await emit_delta(full_text)
                        prompt_tokens = estimate_tokens(prompt)
                        completion_tokens = estimate_tokens(full_text)
                        return {
                            'text': full_text,
                            'prompt_tokens': prompt_tokens,
                            'completion_tokens': completion_tokens,
                            'total_tokens': prompt_tokens + completion_tokens,
                        }
                    await asyncio.sleep(0.06 if revision else 0.12)
                raise DeliveryUnknown('Muse đã nhận prompt nhưng chưa có câu trả lời hoàn chỉnh.')
        finally:
            self.busy = False

    async def close(self):
        async with self._open_lock:
            context, self.context, self.page = self.context, None, None
            self._launched_headless = False
            self._last_session_check = 0.0
            self._session_check_origin = None
            self.session_info = None
            self.last_quota = None
            self.turns_in_thread = 0
            if context:
                try:
                    await context.close()
                except Exception:
                    pass
            if self.playwright:
                pw, self.playwright = self.playwright, None
                try:
                    await pw.stop()
                except Exception:
                    pass
