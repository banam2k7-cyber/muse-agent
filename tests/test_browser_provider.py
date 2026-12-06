import asyncio
import functools
import http.server
import threading

from playwright.async_api import async_playwright

from backend.config import BrowserSettings, Settings
from backend.providers import BrowserProvider


def test_browser_waits_for_editor_and_completed_json(tmp_path):
    (tmp_path / "index.html").write_text("""<!doctype html><html><body>
      <div id="root"></div><div id="answers"></div>
      <script>
      setTimeout(() => {
        document.querySelector('#root').innerHTML='<textarea aria-label="Message"></textarea><button aria-label="Send">Send</button><button aria-label="Stop" hidden>Stop</button>';
        document.querySelector('[aria-label="Send"]').onclick = () => {
          const input=document.querySelector('textarea').value;
          const request=input.match(/request_id: ([a-f0-9-]+)/)[1];
          const user=document.createElement('div');user.dataset.messageRole='user';user.textContent=input;document.querySelector('#answers').append(user);
          document.querySelector('[aria-label="Stop"]').hidden=false;
          const wrapper=document.createElement('div'); wrapper.dataset.messageRole='assistant';
          wrapper.innerHTML='<div data-hatch-assistant-message-body="true"><pre>json Copy<code>{"type":"final","message":"</code></pre></div>';
          document.querySelector('#answers').append(wrapper);
          setTimeout(() => {wrapper.querySelector('code').textContent='{"protocol_version":2,"request_id":"'+request+'","type":"final","message":"browser fixture OK"}'; document.querySelector('[aria-label="Stop"]').hidden=true;},1400);
        };
      },600);
      </script></body></html>""", "utf-8")
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp_path))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    async def scenario():
        settings = Settings(tmp_path / "data")
        settings.browser = BrowserSettings(url=f"http://127.0.0.1:{server.server_port}/index.html", stable_seconds=1, timeout_seconds=20)
        provider = BrowserProvider(settings)
        async with async_playwright() as playwright:
            context = await playwright.chromium.launch(headless=True)
            provider.page = await context.new_page()
            await provider.page.goto(settings.browser.url, wait_until="domcontentloaded")
            action = await provider.generate([{"role": "user", "data": {"prompt": "test"}}], 0)
            assert action.type == "final"
            assert action.message == "browser fixture OK"
            assert await provider.page.locator('textarea').input_value()
            await context.close()

    try:
        asyncio.run(scenario())
    finally:
        server.shutdown()
        server.server_close()


def test_browser_open_reuses_first_page_recovers_blank_and_serializes(tmp_path):
    (tmp_path / "index.html").write_text("<!doctype html><html><body><p>Muse Mock</p></body></html>", "utf-8")
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp_path))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    class FakeCDP:
        def __init__(self):
            self.calls = []
            self.detached = False

        async def send(self, method, params=None):
            self.calls.append((method, params))
            if method == "Browser.getWindowForTarget":
                return {"windowId": 1}
            return {}

        async def detach(self):
            self.detached = True

    class FakePage:
        def __init__(self, url="about:blank"):
            self.url = url
            self.closed = False
            self.gotos = []
            self.brought_to_front = 0

        def is_closed(self):
            return self.closed

        async def goto(self, target, **kwargs):
            self.gotos.append(target)
            self.url = target

        async def bring_to_front(self):
            self.brought_to_front += 1

    class FakeContext:
        def __init__(self, pages):
            self.pages = pages
            self.new_pages = 0
            self.cdp = FakeCDP()

        def on(self, *_args):
            pass

        async def new_page(self):
            self.new_pages += 1
            page = FakePage()
            self.pages.append(page)
            return page

        async def new_cdp_session(self, _page):
            return self.cdp

        async def close(self):
            pass

    async def scenario():
        settings = Settings(tmp_path / "data")
        url = f"http://127.0.0.1:{server.server_port}/index.html"
        settings.browser = BrowserSettings(url=url)
        provider = BrowserProvider(settings)
        blank_page = FakePage("about:blank")
        provider.context = FakeContext([blank_page])

        results = await asyncio.gather(provider.open(), provider.open())
        assert all(r["opened"] for r in results)
        assert provider.page is blank_page
        assert provider.context.new_pages == 0
        assert blank_page.gotos == [url]
        assert blank_page.brought_to_front == 2
        assert ("Browser.setWindowBounds", {"windowId": 1, "bounds": {"windowState": "normal"}}) in provider.context.cdp.calls

        # Closed page recovers cleanly with a new page navigated to url.
        blank_page.closed = True
        await provider.open()
        assert provider.context.new_pages == 1
        assert provider.page.url == url

        # begin_run navigates only once when switching away from a previous thread URL.
        provider.page.url = "https://muse.ai/thread/old-thread"
        provider.page.gotos.clear()
        await provider.begin_run(None)
        assert provider.page.gotos == [url]
        await provider.end_run()

    try:
        asyncio.run(scenario())
    finally:
        server.shutdown()
        server.server_close()


def test_browser_chat_mode_streams_plain_markdown_and_preserves_code(tmp_path):
    (tmp_path / "index.html").write_text("""<!doctype html><html><head><meta charset="utf-8"></head><body>
      <textarea aria-label="Message"></textarea>
      <button aria-label="Send">Send</button>
      <button aria-label="Stop" hidden>Stop</button>
      <div id="answers"></div>
      <script>
      document.querySelector('[aria-label="Send"]').onclick = () => {
        const input = document.querySelector('textarea').value;
        const user = document.createElement('div');
        user.dataset.messageRole = 'user';
        user.textContent = input;
        document.querySelector('#answers').append(user);
        document.querySelector('[aria-label="Stop"]').hidden = false;
        const wrapper = document.createElement('div');
        wrapper.dataset.messageRole = 'assistant';
        wrapper.innerHTML = '<div data-hatch-assistant-message-body="true"><p>Xin chào bạn</p></div>';
        document.querySelector('#answers').append(wrapper);
        setTimeout(() => {
          wrapper.firstElementChild.innerHTML = '<p>Xin chào bạn, ví dụ:</p><pre><button>Copy</button><code class="language-python">print("ok")</code></pre>';
          document.querySelector('[aria-label="Stop"]').hidden = true;
        }, 400);
      };
      </script></body></html>""", "utf-8")
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp_path))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    async def scenario():
        settings = Settings(tmp_path / "data")
        settings.browser = BrowserSettings(url=f"http://127.0.0.1:{server.server_port}/index.html", stable_seconds=1, timeout_seconds=20)
        provider = BrowserProvider(settings)
        events = []
        async with async_playwright() as playwright:
            context = await playwright.chromium.launch(headless=True)
            provider.page = await context.new_page()
            await provider.page.goto(settings.browser.url, wait_until="domcontentloaded")
            action = await provider.generate([{"role": "user", "data": {"prompt": "alo", "mode": "chat"}}], 0, progress=events.append, mode="chat")
            assert action.type == "final"
            assert "Xin chào bạn" in action.message
            assert '```python\nprint("ok")\n```' in action.message
            assert "Copy" not in action.message
            previews = [e.get("preview") for e in events if e.get("type") == "progress" and e.get("preview")]
            assert any("Xin chào bạn" in p for p in previews)
            await context.close()

    try:
        asyncio.run(scenario())
    finally:
        server.shutdown()
        server.server_close()


def test_group1_pure_helpers():
    from backend.providers import detect_muse_service_issue, estimate_tokens, parse_quota_text

    assert estimate_tokens("") == 0
    assert estimate_tokens("abcd") == 1
    assert estimate_tokens("abcde") == 2
    assert estimate_tokens("你好世界") == 4
    assert estimate_tokens("你好ab") == 3

    en_quota = parse_quota_text(
        "Profile\nUsage\nPro plan\nWeekly limit resets on Sep 30\n12% used\n"
        "Additional tokens\nNever expires\n5% used (1.9B tokens left)\nLanguage\nEnglish"
    )
    assert en_quota["found"] is True
    assert en_quota["plan"] == "Pro plan"
    assert en_quota["weekly_used_pct"] == 12
    assert en_quota["weekly_reset"] == "Sep 30"
    assert en_quota["extra_used_pct"] == 5
    assert en_quota["extra_left"] == "1.9B tokens left"
    assert en_quota["extra_expires"] == "never"

    zh_quota = parse_quota_text("用量\n免費方案\n每週上限將於 10月1日 重置\n已使用 45.5%\n語言")
    assert zh_quota["found"] is True
    assert zh_quota["weekly_used_pct"] == 45.5
    assert zh_quota["weekly_reset"] == "10月1日"

    no_pct = parse_quota_text("Usage\nFree plan\nLanguage")
    assert no_pct["found"] is False

    assert detect_muse_service_issue("Weekly limit reached. Please upgrade.")[0] == "quota_exceeded"
    assert detect_muse_service_issue("The service is temporarily unavailable, please try again later.")[0] == "service_busy"
    assert detect_muse_service_issue("```python\nprint('service is temporarily unavailable')\n```") is None
    assert detect_muse_service_issue("Đây là câu trả lời bình thường.") is None


def test_group1_session_wake_login_dialog_scroll_quota_and_busy(tmp_path):
    import json
    import time
    import pytest
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    state = {"session_status": 200, "vm_state": "STOPPED", "wake_calls": 0}

    class MockMuseHandler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            if self.path == "/api/session":
                if state["session_status"] == 401:
                    self.send_response(401)
                    self.end_headers()
                    return
                body = json.dumps({
                    "status": "assigned",
                    "vm_id": "vm-test-1",
                    "vm_state": state["vm_state"],
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/login.html":
                html = b"<!doctype html><html><body><h1>Sign in to Muse</h1><button>Log in</button></body></html>"
            elif self.path == "/busy.html":
                html = b"""<!doctype html><html><body>
                  <textarea aria-label="Message"></textarea>
                  <button aria-label="Send">Send</button>
                  <button aria-label="Stop" hidden>Stop</button>
                  <div id="answers"></div>
                  <script>
                  window.calls = 0;
                  document.querySelector('[aria-label="Send"]').onclick = () => {
                    window.calls++;
                    const user = document.createElement('div');
                    user.dataset.messageRole = 'user';
                    user.textContent = document.querySelector('textarea').value;
                    document.querySelector('#answers').append(user);
                    document.querySelector('[aria-label="Stop"]').hidden = false;
                    const ans = document.createElement('div');
                    ans.dataset.messageRole = 'assistant';
                    ans.innerHTML = '<div data-hatch-assistant-message-body="true"><p>The service is temporarily unavailable, please try again later.</p></div>';
                    document.querySelector('#answers').append(ans);
                    setTimeout(() => { document.querySelector('[aria-label="Stop"]').hidden = true; }, 120);
                  };
                  </script></body></html>"""
            else:
                html = b"""<!doctype html><html><body style="margin:0">
                  <div id="chatScroll" class="hatch-chat-scroll" style="height:180px;overflow-y:auto;">
                    <div style="height:400px">Old messages</div>
                    <div id="answers"></div>
                  </div>
                  <div id="promoDialog" role="dialog" aria-modal="true">
                    <p>Welcome notice</p>
                    <button id="closePromo" aria-label="Close">X</button>
                  </div>
                  <div id="menu" role="menu" hidden>
                    <div role="menuitem" id="menuSettings"><span>Settings</span><span>Ctrl+,</span></div>
                  </div>
                  <div id="quotaDialog" role="dialog" aria-modal="true" hidden>
                    <div>Usage</div>
                    <div>Pro plan</div>
                    <div>Weekly limit resets on Oct 12</div>
                    <div>23% used</div>
                    <div>Additional tokens</div>
                    <div>Never expires</div>
                    <div>10% used (900M tokens left)</div>
                  </div>
                  <button data-testid="hatch-dock-more" aria-label="Settings">Dock</button>
                  <textarea aria-label="Message"></textarea>
                  <button aria-label="Send">Send</button>
                  <button aria-label="Stop" hidden>Stop</button>
                  <script>
                  document.querySelector('#chatScroll').scrollTop = 0;
                  document.querySelector('#closePromo').onclick = () => {
                    document.querySelector('#promoDialog').hidden = true;
                  };
                  document.querySelector('[data-testid="hatch-dock-more"]').addEventListener('pointerdown', () => {
                    document.querySelector('#menu').hidden = false;
                  });
                  document.querySelector('#menuSettings').onclick = () => {
                    document.querySelector('#menu').hidden = true;
                    document.querySelector('#quotaDialog').hidden = false;
                  };
                  document.addEventListener('keydown', e => {
                    if (e.key === 'Escape') {
                      document.querySelector('#menu').hidden = true;
                      document.querySelector('#quotaDialog').hidden = true;
                    }
                  });
                  document.querySelector('[aria-label="Send"]').onclick = () => {
                    const input = document.querySelector('textarea').value;
                    const request = input.match(/request_id: ([a-f0-9-]+)/)[1];
                    const user = document.createElement('div');
                    user.dataset.messageRole = 'user';
                    user.textContent = input;
                    document.querySelector('#answers').append(user);
                    document.querySelector('[aria-label="Stop"]').hidden = false;
                    const wrapper = document.createElement('div');
                    wrapper.dataset.messageRole = 'assistant';
                    wrapper.innerHTML = '<div data-hatch-assistant-message-body="true"><pre><code></code></pre></div>';
                    document.querySelector('#answers').append(wrapper);
                    setTimeout(() => {
                      wrapper.querySelector('code').textContent = JSON.stringify({
                        protocol_version: 2,
                        request_id: request,
                        type: 'final',
                        message: 'dialog + scroll OK',
                      });
                      document.querySelector('[aria-label="Stop"]').hidden = true;
                    }, 150);
                  };
                  </script></body></html>"""
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html)

        def do_POST(self):
            if self.path == "/api/hatch/vm/wake":
                state["wake_calls"] += 1
                state["vm_state"] = "RUNNING"
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok":true}')
                return
            self.send_response(404)
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), MockMuseHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{server.server_port}"

    async def scenario():
        settings = Settings(tmp_path / "data")
        settings.browser = BrowserSettings(url=f"{base_url}/index.html", stable_seconds=1, timeout_seconds=15)
        provider = BrowserProvider(settings)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(headless=True)
            provider.page = await browser.new_page()
            await provider.page.goto(settings.browser.url, wait_until="domcontentloaded")

            # 1. check_session wakes STOPPED VM and caches RUNNING state
            events = []
            sess = await provider.check_session(wake_vm=True, force=True, progress=events.append)
            assert sess["supported"] is True
            assert sess["wake_requested"] is True
            assert state["wake_calls"] == 1
            assert any(e.get("state") == "vm_waking" for e in events)
            cached = await provider.check_session(wake_vm=True, force=False)
            assert cached["vm_state"] == "RUNNING"
            assert state["wake_calls"] == 1

            # 2. Blocking dialog dismissed, virtualized list scrolled, token estimates populated
            action = await provider.generate([{"role": "user", "data": {"prompt": "hello"}}], 0)
            assert action.type == "final"
            assert action.message == "dialog + scroll OK"
            assert await provider.page.evaluate("document.querySelector('#promoDialog').hidden") is True
            assert await provider.page.evaluate("document.querySelector('#chatScroll').scrollTop > 0") is True
            m = provider.metrics[-1]
            assert m["est_prompt_tokens"] > 0
            assert m["est_completion_tokens"] > 0
            assert m["est_total_tokens"] == m["est_prompt_tokens"] + m["est_completion_tokens"]

            # 3. Quota reader parses Settings -> Usage and closes dialog afterward
            quota = await provider.read_quota()
            assert quota["found"] is True
            assert quota["plan"] == "Pro plan"
            assert quota["weekly_used_pct"] == 23
            assert quota["extra_left"] == "900M tokens left"
            assert provider.last_quota == quota
            assert await provider.page.evaluate("document.querySelector('#quotaDialog').hidden") is True

            # 4. 401 session check raises login error
            state["session_status"] = 401
            with pytest.raises(ValueError, match="hết hạn"):
                await provider.check_session(force=True)
            state["session_status"] = 200

            # 5. Service busy fast-fail (no repair retry)
            settings.browser.url = f"{base_url}/busy.html"
            await provider.page.goto(settings.browser.url, wait_until="domcontentloaded")
            with pytest.raises(ValueError, match="quá tải"):
                await provider.generate([{"role": "user", "data": {"prompt": "hi"}}], 0)
            assert await provider.page.evaluate("window.calls") == 1

            # 6. Early login wall detection fails fast (< 3s)
            await provider.page.goto(f"{base_url}/login.html", wait_until="domcontentloaded")
            login_events = []
            t0 = time.monotonic()
            with pytest.raises(ValueError, match="đăng nhập"):
                await provider.generate([{"role": "user", "data": {"prompt": "hi"}}], 0, progress=login_events.append)
            assert time.monotonic() - t0 < 3.0
            assert any(e.get("state") == "login_required" for e in login_events)

            # 7. False-positive guard: literal "Connecting..." and "Still sending" inside message/code does NOT trigger vm_waking or failure
            await provider.page.goto(f"{base_url}/index.html", wait_until="domcontentloaded")
            await provider.page.evaluate("""() => {
              const old = document.createElement('div');
              old.dataset.messageRole = 'user';
              old.textContent = 'Debug Connecting... and Still sending in my app';
              document.querySelector('#answers').append(old);
            }""")
            fp_events = []
            fp_action = await provider.generate([{"role": "user", "data": {"prompt": "Connecting... Still sending"}}], 0, progress=fp_events.append)
            assert fp_action.type == "final"
            assert not any(e.get("state") == "vm_waking" for e in fp_events)

            # 8. close() clears cached session_info and last_quota
            provider.context = browser
            await provider.close()
            assert provider.session_info is None
            assert provider.last_quota is None

    try:
        asyncio.run(scenario())
    finally:
        server.shutdown()
        server.server_close()


def test_group2_attach_image_and_chat_complete(tmp_path):
    png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

    class MockAttachmentHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            html = b"""<!doctype html><html><body>
              <form>
                <input type="file" id="fileInput">
                <textarea aria-label="Message"></textarea>
                <button type="button" aria-label="Send">Send</button>
                <button type="button" aria-label="Stop" hidden>Stop</button>
              </form>
              <div id="chat"></div>
              <script>
                window.attachedNames = [];
                document.getElementById('fileInput').addEventListener('change', e => {
                  window.attachedNames = [...e.target.files].map(f => f.name);
                });
                document.querySelector('[aria-label="Send"]').addEventListener('click', () => {
                  const u = document.createElement('div');
                  u.setAttribute('data-message-role', 'user');
                  u.textContent = document.querySelector('textarea').value;
                  document.getElementById('chat').appendChild(u);

                  const stop = document.querySelector('[aria-label="Stop"]');
                  stop.hidden = false;
                  const a = document.createElement('div');
                  a.setAttribute('data-message-role', 'assistant');
                  const body = document.createElement('div');
                  body.setAttribute('data-hatch-assistant-message-body', '');
                  a.appendChild(body);
                  document.getElementById('chat').appendChild(a);

                  setTimeout(() => { body.textContent = 'Part 1 '; }, 40);
                  setTimeout(() => {
                    body.textContent = 'Part 1 Part 2';
                    stop.hidden = true;
                  }, 120);
                });
              </script>
            </body></html>"""
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockAttachmentHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{server.server_port}/"

    async def scenario():
        settings = Settings(tmp_path / "data")
        settings.save_browser(BrowserSettings(url=base_url, stable_seconds=1, timeout_seconds=15, headless=True))
        provider = BrowserProvider(settings)
        try:
            staged = provider.attachments.stage_batch([{"name": "pic.png", "mime": "image/png", "data_b64": png_b64}])
            paths = provider.attachments.resolve_ids(staged)
            deltas = []
            res = await provider.chat_complete("Analyze this", attachment_paths=paths, on_delta=deltas.append)
            assert res["text"] == "Part 1 Part 2"
            assert "".join(deltas) == "Part 1 Part 2"
            attached = await provider.page.evaluate("window.attachedNames")
            assert len(attached) == 1 and attached[0].endswith(".png")
            focus_res = await provider.focus()
            assert focus_res["headless"] is True
            assert focus_res["focused"] is False
        finally:
            await provider.close()

    try:
        asyncio.run(scenario())
    finally:
        server.shutdown()
        server.server_close()
