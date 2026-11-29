import asyncio
import functools
import http.server
import json
import threading
import uuid

import pytest
from playwright.async_api import async_playwright
from backend.config import Settings, BrowserSettings
from backend.providers import BrowserProvider, BrowserReplyError, DeliveryUnknown

@pytest.mark.parametrize('mode', ['identical', 'repair', 'invalid', 'wrong_id', 'lost_ack'])
def test_browser_delivery_and_format_faults(tmp_path, mode):
    html = '''<!doctype html><body><textarea></textarea><button id="send">Send</button><button id="stop" hidden>Stop</button><div id="messages"></div><script>
      window.calls=0;
      document.querySelector('#send').onclick=()=>{
        window.calls++;
        const text=document.querySelector('textarea').value;
        const id=text.match(/bridge_delivery:([a-f0-9-]+):/)[1];
        if(MODE!=='lost_ack'){
          const user=document.createElement('div');user.dataset.messageRole='user';user.textContent=text;document.querySelector('#messages').append(user);
        }
        document.querySelector('#stop').hidden=false;
        const answer=document.createElement('div');answer.dataset.messageRole='assistant';answer.dataset.messageId=crypto.randomUUID();answer.innerHTML='<div data-hatch-assistant-message-body><pre><code></code></pre></div>';
        document.querySelector('#messages').append(answer);
        // Reorder an old reply after the new body; matching must use this request ID.
        const old=[...document.querySelectorAll('[data-message-role="assistant"]')][0];
        if(old!==answer)document.querySelector('#messages').append(old);
        setTimeout(()=>{
          const reply={protocol_version:2,request_id:MODE==='wrong_id'?'incorrect-id':id,type:'final',message:'same response'};
          answer.querySelector('code').textContent=(MODE==='invalid'||MODE==='repair'&&window.calls===1)?'broken "JSON':JSON.stringify(reply);
          document.querySelector('#stop').hidden=true;
        },300);
      };
    </script>'''.replace('MODE', json.dumps(mode))
    (tmp_path/'index.html').write_text(html, 'utf-8')
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp_path)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    async def scenario():
        settings = Settings(tmp_path/'data')
        settings.browser = BrowserSettings(url=f'http://127.0.0.1:{server.server_port}/index.html', input_selector='textarea', send_selector='#send', stop_selector='#stop', timeout_seconds=10)
        provider = BrowserProvider(settings)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(headless=True)
            provider.page = await browser.new_page()
            await provider.page.goto(settings.browser.url)
            events = []
            history = [{'role': 'user', 'data': {'prompt': 'test'}}]
            if mode in {'invalid', 'wrong_id'}:
                with pytest.raises(BrowserReplyError):
                    await provider.generate(history, 0, progress=events.append)
                assert await provider.page.evaluate('window.calls') == 2
            elif mode == 'lost_ack':
                with pytest.raises(DeliveryUnknown):
                    await provider.generate(history, 0, progress=events.append)
                assert await provider.page.evaluate('window.calls') == 1
            else:
                first = await provider.generate(history, 0, progress=events.append)
                assert first.message == 'same response'
                if mode == 'identical':
                    history.append({'role':'tool','data':{'ok':True}})
                    second = await provider.generate(history, 1, progress=events.append)
                    assert second.request_id != first.request_id
                    assert second.message == first.message
                    assert len(provider.metrics) == 2
                    assert provider.metrics[1]['sent_characters'] < provider.metrics[0]['sent_characters']
                assert await provider.page.evaluate('window.calls') == 2
                assert provider.metrics[-1]['settle_ms'] < 1200  # Invalid JSON keeps the conservative 4s guard.
            await browser.close()
    try:
        asyncio.run(scenario())
    finally:
        server.shutdown(); server.server_close()


def test_browser_format_repair_guides_run_command_out_of_tools_batch(tmp_path):
    html = '''<!doctype html><body><textarea></textarea><button id="send">Send</button><button id="stop" hidden>Stop</button><div id="messages"></div><script>
      window.calls=0;
      window.prompts=[];
      document.querySelector('#send').onclick=()=>{
        window.calls++;
        const text=document.querySelector('textarea').value;
        window.prompts.push(text);
        const id=text.match(/bridge_delivery:([a-f0-9-]+):/)[1];
        const user=document.createElement('div');user.dataset.messageRole='user';user.textContent=text;document.querySelector('#messages').append(user);
        document.querySelector('#stop').hidden=false;
        const answer=document.createElement('div');answer.dataset.messageRole='assistant';answer.dataset.messageId=crypto.randomUUID();answer.innerHTML='<div data-hatch-assistant-message-body><pre><code></code></pre></div>';
        document.querySelector('#messages').append(answer);
        setTimeout(()=>{
          const reply = window.calls === 1
            ? {protocol_version:2,request_id:id,type:'tools',message:'mixed',calls:[{tool:'list_files',args:{path:'.'}},{tool:'run_command',args:{command:'git status'}}]}
            : {protocol_version:2,request_id:id,type:'tools',message:'read only',calls:[{tool:'list_files',args:{path:'.'}}]};
          answer.querySelector('code').textContent=JSON.stringify(reply);
          document.querySelector('#stop').hidden=true;
        },200);
      };
    </script>'''
    (tmp_path/'index.html').write_text(html, 'utf-8')
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp_path)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    async def scenario():
        settings = Settings(tmp_path/'data')
        settings.browser = BrowserSettings(url=f'http://127.0.0.1:{server.server_port}/index.html', input_selector='textarea', send_selector='#send', stop_selector='#stop', timeout_seconds=10)
        provider = BrowserProvider(settings)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(headless=True)
            provider.page = await browser.new_page()
            await provider.page.goto(settings.browser.url)
            action = await provider.generate([{'role': 'user', 'data': {'prompt': 'check repo'}}], 0)
            prompts = await provider.page.evaluate('window.prompts')
            assert len(prompts) == 2
            assert 'Reason:' in prompts[1]
            assert '"type":"tools"' in prompts[1]
            assert 'run_command' in prompts[1]
            assert '<role>' not in prompts[1]
            assert action.type == 'tools'
            assert len(action.calls) == 1
            assert action.calls[0].tool == 'list_files'
            await browser.close()
    try:
        asyncio.run(scenario())
    finally:
        server.shutdown(); server.server_close()
