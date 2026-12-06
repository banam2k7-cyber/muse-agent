"""Render the shipped Cursor-style sidebar UI in Chromium with a mock extension bridge."""
import functools
import http.server
import os
import shutil
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright


def test_shipped_chat_ui(tmp_path):
    project = Path(__file__).resolve().parents[1]
    media = project / "extension" / "media"
    html = (media / "chat.html").read_text("utf-8")
    html = html.replace("{{CSP}}", "'self'").replace("{{NONCE}}", "testnonce").replace("{{CSS}}", "/chat.css").replace("{{MARKDOWN}}", "/markdown.js").replace("{{RENDER_SCRIPT}}", "/chat-render.js").replace("{{COMPOSER_SCRIPT}}", "/chat-composer.js").replace("{{SCRIPT}}", "/chat.js")
    html = html.replace('<script nonce="testnonce" src="/markdown.js">', '<script nonce="testnonce" src="/bridge.js"></script><script nonce="testnonce" src="/markdown.js">')
    for name in ("chat.css", "markdown.js", "chat-render.js", "chat-composer.js", "chat.js"):
        shutil.copy(media / name, tmp_path / name)
    (tmp_path / "theme.css").write_text(""":root{--vscode-font-family:Segoe UI,Arial,sans-serif;--vscode-editor-font-family:Consolas,monospace;--vscode-sideBar-background:#141820;--vscode-sideBar-foreground:#e7edf5;--vscode-sideBar-border:#252d3a;--vscode-editor-background:#10151c;--vscode-editor-foreground:#e7edf5;--vscode-descriptionForeground:#8f9eb2;--vscode-panel-border:#2a3442;--vscode-button-background:#3978d5;--vscode-button-foreground:#fff;--vscode-button-hoverBackground:#4a89e8;--vscode-button-secondaryBackground:#1c2633;--vscode-button-secondaryForeground:#c8d5e6;--vscode-button-secondaryHoverBackground:#2a3748;--vscode-input-background:#151e2a;--vscode-input-foreground:#e7edf5;--vscode-input-border:#2a3442;--vscode-textCodeBlock-background:#151e2a;--vscode-inputValidation-errorBorder:#d65f67;--vscode-testing-iconPassed:#76cfac;--vscode-focusBorder:#74a7ef}""", "utf-8")
    (tmp_path / "index.html").write_text(html.replace('<link rel="stylesheet" href="/chat.css">', '<link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/chat.css">'), "utf-8")
    (tmp_path / "bridge.js").write_text("""
    window.sent = [];
    window.acquireVsCodeApi = () => ({postMessage: m => window.sent.push(m)});
    window.emit = data => window.dispatchEvent(new MessageEvent('message', {data}));
    """, "utf-8")
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp_path))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            page = browser.new_page(viewport={"width": 380, "height": 840})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(f"http://127.0.0.1:{server.server_port}/index.html")
            assert page.evaluate("window.sent[0].type") == "ready"
            assert page.locator(".suggestion-card").count() == 3
            assert page.locator("#send").is_disabled()
            headline_font = page.locator(".empty-headline").evaluate("el => getComputedStyle(el).fontFamily")
            assert "Georgia" not in headline_font
            artifacts = Path(os.environ.get('MUSE_AGENT_DEV_HOME', project.parent / (project.name + '-runtime'))) / 'artifacts'
            artifacts.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(artifacts / 'chat-empty-preview.png'))

            page.evaluate("window.emit({type:'workspace',path:'D:/demo'})")
            assert page.locator("#workspace").get_attribute("title") == "D:/demo"
            page.evaluate("window.emit({type:'backend',browser:{url:'https://muse.ai/', input_selector:'textarea',send_selector:'',response_selector:'',stop_selector:'',timeout_seconds:180,stable_seconds:4}})")
            assert page.locator("#statusLine").get_attribute("title")
            page.evaluate("window.emit({type:'context',activeFile:'src/app.py',selection:{path:'src/app.py',start_line:10,end_line:15},diagnosticsCount:2})")
            assert page.locator(".chip").count() == 2

            # Test @ mention keyboard navigation (ArrowDown + Enter attaches file without submitting)
            page.evaluate("window.emit({type:'files',files:['src/alpha.py','src/beta.py']})")
            prompt_box = page.locator("#prompt")
            prompt_box.focus()
            prompt_box.type("@src/")
            assert page.locator("#mentionMenu").is_visible()
            page.keyboard.press("ArrowDown")
            page.keyboard.press("Enter")
            assert page.locator("#mentionMenu").is_hidden()
            assert page.locator(".chip", has_text="@src/beta.py").count() == 1
            assert page.evaluate("window.sent.at(-1).type") != "start"

            # Switch mode via compact composer dropdown to Chat and test Shift+Enter / Enter / Esc
            page.locator("#modeTrigger").click()
            page.get_by_role("menuitemradio", name="Chat").click()
            assert page.locator("#modeLabel").text_content() == "Chat"
            prompt_box = page.locator("#prompt")
            prompt_box.focus()
            prompt_box.type("Dòng 1")
            page.keyboard.press("Shift+Enter")
            prompt_box.type("Dòng 2")
            assert prompt_box.input_value() == "Dòng 1\nDòng 2"
            assert page.locator("#send").is_enabled()
            page.keyboard.press("Enter")
            last_sent = page.evaluate("window.sent.at(-1)")
            assert last_sent["type"] == "start"
            assert last_sent["mode"] == "chat"
            assert last_sent["prompt"] == "Dòng 1\nDòng 2"
            assert page.locator("#stop").is_visible()
            # Open Browser button stays enabled while busy so user can bring up Muse window mid-run
            assert page.locator("#openBrowser").is_enabled()
            page.locator("#openBrowser").click()
            assert page.evaluate("window.sent.at(-1).type") == "openBrowser"
            page.evaluate("window.emit({type:'backend',browser:{url:'https://muse.ai/',input_selector:'textarea',send_selector:'',response_selector:'',stop_selector:'',timeout_seconds:180,stable_seconds:4},browser_open:true})")
            assert page.locator("#openBrowser").is_enabled()

            # Esc stops while busy — must emit exactly one stop event (no duplicate from document listener)
            stop_before = page.evaluate("window.sent.filter(m => m.type === 'stop').length")
            page.keyboard.press("Escape")
            assert page.evaluate("window.sent.at(-1).type") == "stop"
            assert page.evaluate("window.sent.filter(m => m.type === 'stop').length") == stop_before + 1

            # Messages, collapsed tool-call details, regex-safe tool names, failed step error card, inline approval, checkpoint undo, Markdown code card, and XSS safety
            page.evaluate("window.emit({type:'user',message:'Dòng 1\\nDòng 2'})")
            page.evaluate("window.emit({type:'tool_call',tool:'mcp.a+b',message:'mcp.a+b: Kiểm tra tên tool đặc biệt',args:{x:1}})")
            page.evaluate("window.emit({type:'tool_result',tool:'mcp.a+b',result:{ok:true,output:'ok'}})")
            page.evaluate("window.emit({type:'tool_call',tool:'run_command',message:'Mở YouTube kênh MixiGaming',args:{command:'xdg-open https://youtube.com/@MixiGaming',cwd:'.',timeout_seconds:60}})")
            page.evaluate("window.emit({type:'tool_result',tool:'run_command',result:{ok:false,exit_code:127,output:'/bin/sh: 1: xdg-open: not found\\n'}})")
            assert page.locator(".step-error-card").count() == 1
            assert page.locator(".step-detail-toggle").first.get_attribute("aria-expanded") == "false"
            assert page.locator(".step-detail").first.is_hidden()
            page.locator(".thinking-box > summary").first.click()
            page.locator(".step-detail-toggle").first.click()
            assert page.locator(".step-detail-toggle").first.get_attribute("aria-expanded") == "true"
            assert page.locator(".step-detail").first.is_visible()
            page.locator(".step-detail-toggle").first.click()
            assert page.locator(".step-detail").first.is_hidden()
            page.locator(".thinking-box > summary").first.click()

            # Live streaming preview renders markdown incrementally before final arrives
            page.evaluate("window.emit({type:'progress',characters:32,preview:'Đang kiểm tra **src/app.py**'})")
            assert page.locator(".stream-preview").is_visible()
            assert page.locator(".stream-preview .file-link").count() == 1
            page.evaluate("window.emit({type:'tool_call',tool:'edit_file',message:'Sửa app.py',args:{path:'src/app.py'}})")
            page.evaluate("window.emit({type:'approval_request',id:'appr-1',kind:'write',path:'src/app.py',created:false,preview:'- x = 1\\n+ x = 2'})")
            assert page.locator(".approval-card .diff-add").count() == 1
            page.get_by_role("button", name="Chấp nhận").click()
            assert page.evaluate("window.sent.at(-1)") == {"type": "approval_response", "approvalId": "appr-1", "approved": True}

            page.evaluate("window.emit({type:'checkpoint',id:'undo-1',path:'src/app.py',created:false})")
            page.get_by_role("button", name="Hoàn tác").click()
            assert page.evaluate("window.sent.at(-1)") == {"type": "undo", "undoId": "undo-1"}
            page.evaluate("window.emit({type:'undone',id:'undo-1',path:'src/app.py'})")

            page.evaluate("window.emit({type:'final',message:'Đã sửa **src/app.py:12**\\n```python\\nprint(1)\\n```'})")
            page.evaluate("window.emit({type:'done'})")
            assert page.locator(".code-card").count() >= 1
            assert page.locator(".file-link").count() >= 1
            # In Chat mode Apply button is hidden; switch to Turbo and verify Apply is visible + autoApprove is sent
            assert page.locator(".code-apply-btn").first.is_hidden()
            page.locator("#modeTrigger").click()
            page.get_by_role("menuitemradio", name="Turbo").click()
            assert page.locator("#modeLabel").text_content() == "Turbo"
            assert page.locator(".code-apply-btn").first.is_visible()
            prompt_box.focus()
            prompt_box.type("Chạy test tự động")
            page.keyboard.press("Enter")
            turbo_sent = page.evaluate("window.sent.at(-1)")
            assert turbo_sent["type"] == "start"
            assert turbo_sent["mode"] == "agent"
            assert turbo_sent["autoApprove"] is True
            page.evaluate("window.emit({type:'done'})")

            # Per-run auto-approve button on approval card sends autoApproveRun=true
            page.evaluate("window.emit({type:'approval_request',id:'appr-turbo',kind:'command',command:'pytest',cwd:'.',timeout:30})")
            appr_box = page.locator(".approval-card:not(.resolved)").first.bounding_box()
            assert appr_box is not None and appr_box["height"] >= 70
            page.get_by_role("button", name="Tự duyệt lượt này").click()
            assert page.evaluate("window.sent.at(-1)") == {"type": "approval_response", "approvalId": "appr-turbo", "approved": True, "autoApproveRun": True}

            # Dangerous command warning hides "Tự duyệt lượt này" and displays warning banner
            page.evaluate("window.emit({type:'approval_request',id:'appr-danger',kind:'command',command:'rm -rf /',cwd:'.',timeout:30,warning:'Lệnh xóa đệ quy cần duyệt thủ công.'})")
            assert page.locator(".approval-warn").count() == 1
            assert page.locator(".approval-card:not(.resolved)").get_by_role("button", name="Tự duyệt lượt này").count() == 0
            page.evaluate("window.emit({type:'done'})")

            # XSS safety: raw HTML is always text, never rendered as elements
            page.evaluate("window.emit({type:'final',message:'<img src=x onerror=alert(1)>'})")
            assert page.locator("#messages img").count() == 0

            # Step-limit checkpoint renders neutral card with "Tiếp tục" (not an error card) and resolves on continue
            err_count_before = page.locator(".error-inline").count()
            page.evaluate("window.emit({type:'step_limit',steps:30,mode:'agent',message:'Đã tạm dừng sau 30 bước.'})")
            page.evaluate("window.emit({type:'done'})")
            assert page.locator(".error-inline").count() == err_count_before
            assert page.locator(".step-limit-card").count() == 1
            cont_btn = page.get_by_role("button", name="Tiếp tục")
            assert cont_btn.is_visible() and cont_btn.is_enabled()
            cont_btn.click()
            cont_sent = page.evaluate("window.sent.at(-1)")
            assert cont_sent["type"] == "start"
            assert cont_sent["isContinue"] is True
            page.evaluate("window.emit({type:'user',message:window.sent.at(-1).prompt})")
            assert page.locator(".step-limit-card.resolved .step-limit-note").last.text_content() == "Đã tiếp tục."
            page.evaluate("window.emit({type:'done'})")

            # Manual user prompt after an unresolved step_limit resolves it as "Đã bỏ qua."
            page.evaluate("window.emit({type:'step_limit',steps:10,mode:'chat',message:'Tạm dừng.'})")
            page.evaluate("window.emit({type:'done'})")
            page.evaluate("window.emit({type:'user',message:'Câu hỏi mới'})")
            assert page.locator(".step-limit-card.resolved .step-limit-note").last.text_content() == "Đã bỏ qua."
            page.evaluate("window.emit({type:'done'})")

            # Unresolved approval card expires cleanly on done, and error emitted while busy still renders Retry
            page.evaluate("window.emit({type:'approval_request',id:'appr-stale',kind:'command',command:'echo hi',cwd:'.',timeout:10})")
            page.evaluate("window.emit({type:'error',message:'Mất kết nối tạm thời',detail:'Traceback: mock detail'})")
            page.evaluate("window.emit({type:'done'})")
            assert page.locator(".approval-card:not(.resolved)").count() == 0
            assert page.get_by_role("button", name="Thử lại").is_visible()
            err_toggle = page.locator(".error-inline .step-detail-toggle").first
            err_detail = page.locator(".error-inline .step-detail").first
            assert err_toggle.get_attribute("aria-expanded") == "false"
            assert err_detail.is_hidden()
            err_toggle.click()
            assert err_toggle.get_attribute("aria-expanded") == "true"
            assert err_detail.is_visible()
            assert "Traceback: mock detail" in (err_detail.text_content() or "")
            err_toggle.click()
            assert err_detail.is_hidden()

            # Config drawer: Escape closes Settings without stopping when idle
            page.get_by_role("button", name="Cấu hình").click()
            assert page.locator("#configuration").is_visible()
            page.keyboard.press("Escape")
            assert page.locator("#configuration").is_hidden()

            page.evaluate("window.emit({type:'settings',maxSteps:35})")
            assert page.locator("#max_steps").input_value() == "35"
            page.get_by_role("button", name="Cấu hình").click()
            page.locator("#response_selector").fill(".assistant-message")
            page.locator("#max_steps").fill("40")
            page.locator("#headless").check()
            page.get_by_role("button", name="Lưu cấu hình").click()
            assert page.evaluate("window.sent.at(-1).config.response_selector") == ".assistant-message"
            assert page.evaluate("window.sent.at(-1).config.headless") is True
            assert page.evaluate("window.sent.at(-1).maxSteps") == 40
            page.get_by_role("button", name="Xem hạn mức").click()
            assert page.evaluate("window.sent.at(-1).type") == "quota"
            assert page.locator("#checkQuota").is_disabled()
            page.evaluate("window.emit({type:'quota',found:true,plan:'Pro plan',weekly_used_pct:42,weekly_reset:'Oct 1'})")
            assert page.locator("#checkQuota").is_enabled()
            assert "Pro plan" in (page.locator("#probeResult").text_content() or "")

            page.get_by_role("button", name="Kiểm tra phiên").click()
            assert page.evaluate("window.sent.at(-1).type") == "wake"
            assert page.locator("#wakeVm").is_disabled()
            page.evaluate("window.emit({type:'session_check',supported:true,ok:false,status:'unassigned'})")
            assert page.locator("#wakeVm").is_enabled()
            assert "chưa sẵn sàng" in (page.locator("#statusLine").text_content() or "")
            page.get_by_role("button", name="Đóng cấu hình").click()

            # Telemetry token badge & Quota badge render and reset on clear
            page.evaluate("window.emit({type:'telemetry',est_prompt_tokens:300,est_completion_tokens:150,est_total_tokens:450,total_ms:1200})")
            assert page.locator("#usageBadge").is_visible()
            assert "~450 tok" in (page.locator("#usageBadge").text_content() or "")
            assert page.locator("#quotaBadge").is_visible()
            assert "Quota 42%" in (page.locator("#quotaBadge").text_content() or "")
            page.evaluate("window.emit({type:'clear'})")
            assert page.locator("#usageBadge").is_hidden()

            # Image attachment button, chip rendering, and submit without text
            page.locator("#attachImage").click()
            assert page.evaluate("window.sent.at(-1).type") == "pickImages"
            page.evaluate("window.emit({type:'attached_images',images:[{name:'demo.png',mime:'image/png',size:2048,data_b64:'iVBORw0KGgo='}]})")
            assert page.locator(".chip.img").count() == 1
            assert "demo.png (2 KB)" in (page.locator(".chip.img").text_content() or "")
            assert page.locator("#messages img").count() == 0
            assert page.locator("#send").is_enabled()
            page.locator("#send").click()
            last_start = page.evaluate("window.sent.at(-1)")
            assert last_start["type"] == "start"
            assert len(last_start["attachedImages"]) == 1
            assert last_start["attachedImages"][0]["name"] == "demo.png"
            assert page.locator(".chip.img").count() == 0
            page.evaluate("window.emit({type:'done',state:'completed'})")
            page.evaluate("window.emit({type:'restore_prompt',prompt:'restored',attachedImages:[{name:'demo.png',mime:'image/png',size:2048,data_b64:'iVBORw0KGgo='}]})")
            assert page.locator("#prompt").input_value() == "restored"
            assert page.locator(".chip.img").count() == 1
            page.locator(".chip.img .chip-x").click()
            page.locator("#prompt").fill("")
            page.evaluate("window.emit({type:'clear'})")

            # Workflow mode: Plan submission -> Plan Card + workflowBar -> Approve & Execute
            page.locator("#modeTrigger").click()
            page.locator('.mode-option[data-mode="workflow"]').click()
            page.locator("#prompt").fill("Xây dựng workflow")
            page.locator("#send").click()
            wf_start = page.evaluate("window.sent.at(-1)")
            assert wf_start["type"] == "start"
            assert wf_start["workflow"] == "plan"
            page.evaluate("""window.emit({
              type: 'workflow_plan',
              workflow: {
                id: 'wf1',
                goal: 'Xây dựng workflow',
                phase: 'awaiting_approval',
                plan: {
                  summary: 'Tóm tắt kế hoạch',
                  steps: [{ id: 's1', title: 'Sửa file', status: 'pending' }],
                  files: ['a.py'],
                  verify_hint: 'pytest',
                  raw_markdown: '### Mục tiêu\\nTóm tắt kế hoạch'
                }
              }
            })""")
            assert page.locator("#workflowBar").is_visible()
            assert page.locator(".workflow-plan-card").count() == 1
            assert page.locator("#messages img").count() == 0
            page.evaluate("window.emit({type:'done',state:'completed'})")
            page.locator(".workflow-approve-btn").click()
            exec_start = page.evaluate("window.sent.at(-1)")
            assert exec_start["type"] == "start"
            assert exec_start["workflow"] == "execute"
            assert page.locator(".workflow-plan-card.resolved").count() == 1
            page.evaluate("window.emit({type:'done',state:'completed'})")
            page.evaluate("window.emit({type:'error',message:'Lỗi thử',prompt:'/workflow Test retry'})")
            page.locator(".retry-btn").last.click()
            retry_start = page.evaluate("window.sent.at(-1)")
            assert retry_start["type"] == "start"
            assert retry_start["mode"] == "agent"
            assert retry_start["workflow"] == "plan"
            page.evaluate("window.emit({type:'done',state:'completed'})")
            page.evaluate("window.emit({type:'clear'})")
            assert page.locator("#workflowBar").is_hidden()
            page.locator("#modeTrigger").click()
            page.locator('.mode-option[data-mode="agent"]').click()

            # Diff highlighting only applies to explicit diff/patch fences, not YAML lists
            page.evaluate("window.emit({type:'final',message:'```yaml\\n- item1\\n- item2\\n```'})")
            yaml_card = page.locator(".code-card").last
            assert yaml_card.locator(".diff-del").count() == 0

            # Blank line inside diff block retains non-zero height
            page.evaluate("window.emit({type:'final',message:'```diff\\n+a\\n\\n-b\\n```'})")
            diff_ctx = page.locator(".code-card").last.locator(".diff-ctx").first
            assert diff_ctx.bounding_box()["height"] > 0

            # Saved webview state survives reload + setMode() without being wiped
            reload_page = browser.new_page(viewport={"width": 380, "height": 840})
            reload_page.route("**/bridge.js", lambda route: route.fulfill(
                content_type="application/javascript",
                body="""
                window.__persisted = { mode: 'chat', messages: [{ kind: 'user', text: 'persisted msg' }, { kind: 'step_limit', steps: 10, text: 'Tạm dừng.', resolved: true, note: 'Đã bỏ qua.' }], seen: [] };
                window.acquireVsCodeApi = () => ({
                  postMessage: () => {},
                  getState: () => window.__persisted,
                  setState: st => { window.__persisted = st; },
                });
                """,
            ))
            reload_page.goto(f"http://127.0.0.1:{server.server_port}/index.html")
            assert reload_page.locator(".msg-user").text_content() == "persisted msg"
            assert reload_page.locator(".step-limit-card.resolved .step-limit-note").text_content() == "Đã bỏ qua."
            reload_page.evaluate("composer.setMode('agent')")
            assert len(reload_page.evaluate("window.__persisted.messages")) == 2
            reload_page.close()

            artifacts = Path(os.environ.get('MUSE_AGENT_DEV_HOME', project.parent / (project.name + '-runtime'))) / 'artifacts'
            artifacts.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(artifacts / 'chat-preview.png'), full_page=True)
            page.set_viewport_size({"width": 320, "height": 780})
            assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
            assert errors == []
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
