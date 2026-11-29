import asyncio
from collections import deque
import json
from pathlib import Path
import time
import uuid
from urllib.parse import urlparse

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


class BrowserReplyError(ValueError):
    def __init__(self, raw: str):
        super().__init__("Muse cần trả đúng một đối tượng JSON theo giao thức agent")
        self.raw_reply = raw[:12000]

class DeliveryUnknown(ValueError):
    state = 'needs_reconciliation'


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
        for key in ('path', 'sha256', 'exit_code', 'replacements'):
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
        self.context = None
        self.page = None
        self.playwright = None
        self.lock = asyncio.Lock()
        self._open_lock = asyncio.Lock()
        self.busy = False
        self.cursor = 0
        self.bootstrap = True
        self.prompt_mode = None
        self.metrics = deque(maxlen=200)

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
                try:
                    self.context = await self.playwright.chromium.launch_persistent_context(
                        str(self.settings.data_dir / "browser-profile"), headless=False,
                        viewport={"width": 1280, "height": 900},
                        args=["--window-position=80,60", "--window-size=1280,900"],
                    )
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
            try:
                cdp = await self.context.new_cdp_session(self.page)
                try:
                    window = await cdp.send("Browser.getWindowForTarget")
                    await cdp.send("Browser.setWindowBounds", {"windowId": window["windowId"], "bounds": {"windowState": "normal"}})
                finally:
                    await cdp.detach()
            except Exception:
                pass
            await self.page.bring_to_front()
            return {"opened": True, "message": "Đăng nhập Muse thủ công trong cửa sổ Chromium. Không đóng cửa sổ này khi chạy agent."}

    def _closed(self):
        self.context = None
        self.page = None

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
            self.prompt_mode = ((session or {}).get('prompt_mode') or 'chat') if usable else None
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

    async def generate(self, history: list[dict], step: int, request_id=None, progress=None, mode: str = 'agent') -> Action:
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
                    prefix = f'Continue the task in {active_mode} mode. Write 1-3 brief lines of reasoning if helpful, then end with one fenced ```json (or ````muse_action for large edits) action using the current request_id.'
            prompt = f"{prefix}\nrequest_id: {request_id}\n{payload}"
            repair_hint = ''
            for attempt in range(2):
                if attempt:
                    reason_line = f"Reason: {repair_hint}\n" if repair_hint else ""
                    prompt = ('Format repair ONLY: the previous reply was rejected and NO tool was executed.\n'
                              + reason_line
                              + 'Return ONE fenced ```json (or ````muse_action) object with protocol_version 2 and request_id ' + request_id
                              + '. Fix the reason above using strict tool arguments and valid escaped JSON.')
                marker = '[bridge_delivery:' + request_id + ':' + str(attempt) + ']'
                text, metric = await self.exchange(prompt + '\n' + marker, marker, request_id, progress, mode=active_mode)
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
                    self.bootstrap = False
                    if self.prompt_mode is None or MODE_RANK[active_mode] > MODE_RANK.get(self.prompt_mode, -1):
                        self.prompt_mode = active_mode
                    return action
                except ValueError as exc:
                    repair_hint = format_repair_hint(exc)
                    plain = (full_text or text).strip()
                    if active_mode == 'chat' and plain and not looks_like_protocol_attempt(plain):
                        self.cursor = history[-1].get('id', len(history)) if history else 0
                        self.bootstrap = False
                        if self.prompt_mode is None:
                            self.prompt_mode = active_mode
                        return Action(type='final', message=plain[:12000], request_id=request_id)
                    if attempt:
                        raise BrowserReplyError(text)
                    progress({'type': 'status', 'message': 'JSON chưa hợp lệ; yêu cầu sửa định dạng một lần, chưa chạy công cụ.'})
            raise AssertionError('unreachable')

    async def exchange(self, prompt, marker, request_id, progress, mode: str = 'agent'):
        config = self.settings.browser
        started = time.monotonic()
        inputs = self.page.locator(config.input_selector)
        try:
            await inputs.first.wait_for(state='visible', timeout=45000)
        except Exception as exc:
            progress({'type': 'state', 'state': 'login_required'})
            raise ValueError('Chưa thấy ô nhập Muse. Kiểm tra đăng nhập/URL/selector.') from exc
        visible = [inputs.nth(i) for i in range(await inputs.count()) if await inputs.nth(i).is_visible()]
        if len(visible) != 1:
            raise ValueError('Ô nhập Muse cần khớp đúng một phần tử hiển thị')
        # Tag existing bodies locally; never mistake an old identical reply for a new message.
        await self.page.locator(config.response_selector).evaluate_all("els => els.forEach(e => {e.dataset.bridgeSeen='1'; e.dataset.bridgeSeenId=e.closest('[data-message-role=assistant]')?.getAttribute('data-message-id') || '';})")
        await self.page.evaluate("""() => {
          if (!window.__bridgeObserver) {
            window.__bridgeRevision=0;
            window.__bridgeObserver=new MutationObserver(()=>window.__bridgeRevision++);
            window.__bridgeObserver.observe(document.body,{subtree:true,childList:true,characterData:true});
          }
        }""")
        await visible[0].fill(prompt, timeout=15000)
        progress({'type': 'state', 'state': 'sending'})
        try:
            if config.send_selector:
                await self.page.locator(config.send_selector).click(timeout=15000)
            else:
                await visible[0].press('Enter')
        except Exception as exc:
            raise DeliveryUnknown('Không rõ Muse đã nhận lần gửi này chưa. Không tự bấm Gửi lại; kiểm tra trình duyệt.') from exc
        # Visible user-message acknowledgment ties delivery to this precise request.
        ack_deadline = time.monotonic() + min(20, config.timeout_seconds)
        ack = False
        while time.monotonic() < ack_deadline:
            try:
                ack = await self.page.locator('[data-message-role="user"]').filter(has_text=marker).count() > 0
                if ack:
                    break
            except Exception as exc:
                if not any(t in str(exc).lower() for t in ('context was destroyed', 'navigation')):
                    raise DeliveryUnknown('Mất ngữ cảnh trang Muse sau khi gửi; không tự gửi lại.') from exc
            await asyncio.sleep(.08)
        if not ack:
            raise DeliveryUnknown('Không thấy xác nhận prompt trong hội thoại Muse. Trạng thái gửi chưa rõ; không tự gửi lại.')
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
            if text.strip() and stopped and time.monotonic()-changed_at >= settle:
                completed = time.monotonic()
                return text, {'request_id': request_id, 'sent_characters': len(prompt),
                              'submit_ack_ms': round((acknowledged-started)*1000),
                              'model_ms': round((changed_at-acknowledged)*1000),
                              'settle_ms': round((completed-changed_at)*1000),
                              'total_ms': round((completed-started)*1000),
                              'assistant_message_id': picked.get('id') if picked else None,
                              'full_text': full_text,
                              **({'thought': thought_text[:4000]} if thought_text else {})}
            await asyncio.sleep(.08 if revision else .15)
        raise DeliveryUnknown('Muse đã nhận prompt nhưng chưa có câu trả lời hoàn chỉnh. Kiểm tra hội thoại; không tự gửi lại.')

    async def close(self):
        async with self._open_lock:
            context, self.context, self.page = self.context, None, None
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
