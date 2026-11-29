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
