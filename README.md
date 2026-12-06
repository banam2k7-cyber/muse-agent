# Muse Agent

Extension VS Code giúp bạn chat, đọc/tìm/sửa file và chạy lệnh terminal ngay trên máy local thông qua **Muse Browser** (Playwright) — **cài 1 file `.vsix` dùng ngay**, kèm lịch sử SQLite, journal chống chạy lặp và cơ chế duyệt thay đổi an toàn.

- **Phiên bản hiện tại:** `0.5.0`
- **Giấy phép:** [MIT](./LICENSE)
- **Trang tải các phiên bản (Releases):** [https://github.com/banam2k7-cyber/muse-agent/releases](https://github.com/banam2k7-cyber/muse-agent/releases)
- **Bản mới nhất:** [https://github.com/banam2k7-cyber/muse-agent/releases/latest](https://github.com/banam2k7-cyber/muse-agent/releases/latest)

---

## Tải về & Cài đặt (Releases)

| Phiên bản | Ngày | Tải trực tiếp | Kiểm tra toàn vẹn | Ghi chú ngắn |
|---|---|---|---|---|
| **v0.5.0** *(Mới nhất)* | 2026-12-06 | [muse-agent-trial-0.5.0.vsix](https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.5.0/muse-agent-trial-0.5.0.vsix) | [SHA256SUMS.txt](https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.5.0/SHA256SUMS.txt) | Hỗ trợ đính kèm ảnh (Multimodal), Headless mode, Local OpenAI API Gateway (`/v1/models`, `/v1/chat/completions`), Agentic Workflow `Plan → Execute → Verify`, Auto-diagnostics sau sửa file, `read_file` theo khoảng dòng + báo ngữ cảnh `edit_file` trượt và Auto-compaction cho phiên dài |
| **v0.4.3** | 2026-12-05 | [muse-agent-trial-0.4.3.vsix](https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.4.3/muse-agent-trial-0.4.3.vsix) | [SHA256SUMS.txt](https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.4.3/SHA256SUMS.txt) | Giới hạn bước mặc định theo chế độ (Chat 10 · Edit 20 · Agent 30, trần 50), setting `museAgent.maxSteps` chỉnh được ngay trong bảng ⚙️ Cấu hình Muse và thẻ checkpoint kèm nút **Tiếp tục** khi chạm giới hạn bước |
| **v0.4.2** | 2026-12-04 | [muse-agent-trial-0.4.2.vsix](https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.4.2/muse-agent-trial-0.4.2.vsix) | [SHA256SUMS.txt](https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.4.2/SHA256SUMS.txt) | Thêm banner thông báo bản mới & tự cập nhật 1-click trong panel chat (kiểm tra SHA-256, nút Tải lại ngay / Để sau, fallback GitHub Releases khi lỗi) |
| **v0.4.1** | 2026-11-29 | [muse-agent-trial-0.4.1.vsix](https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.4.1/muse-agent-trial-0.4.1.vsix) | [SHA256SUMS.txt](https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.4.1/SHA256SUMS.txt) | Sửa lỗi gộp `run_command` vào `"type":"tools"`, cải thiện `format-repair`, tự restart backend cũ khi nâng cấp từ `0.4.0` |

Xem lịch sử chi tiết tại [CHANGELOG.md](./CHANGELOG.md).

### Cài 1 file `.vsix` dùng ngay

**Yêu cầu:** VS Code Desktop `>= 1.95.0` (hoặc IDE dựa trên VS Code) và có sẵn **Google Chrome** hoặc **Microsoft Edge**. Không cần cài Python hay clone mã nguồn.

1. Tải file `muse-agent-trial-0.5.0.vsix` ở bảng trên.
   *(Tuỳ chọn kiểm tra SHA256 trên Windows PowerShell)*:
   ```powershell
   Get-FileHash ".\muse-agent-trial-0.5.0.vsix"
   ```
2. Cài extension vào VS Code (chọn 1 trong 2 cách):
   - **Qua giao diện:** Mở tab **Extensions** (`Ctrl + Shift + X`) → bấm **`...`** ở góc trên bên phải → **`Install from VSIX...`** → chọn file `.vsix` vừa tải.
   - **Qua dòng lệnh:**
     ```powershell
     code --install-extension ".\muse-agent-trial-0.5.0.vsix" --force
     ```
3. Nhấn `Ctrl + Shift + P` → chạy **`Developer: Reload Window`**.
4. Mở một **thư mục dự án local** bất kỳ (**File → Open Folder...**), xác nhận *Trust Workspace*, sau đó mở **Muse Agent** từ thanh bên trái (hoặc `Ctrl + Shift + P` → **`Muse Agent: Mở chat`**):
   - Chọn **Browser** → bấm **Mở Muse** → đăng nhập tài khoản Muse thủ công 1 lần trong cửa sổ trình duyệt riêng.
   - Hoặc chọn **Demo** để thử nhanh kịch bản tạo file + xem diff + duyệt lệnh (không cần đăng nhập).

> **Lưu ý khi nâng cấp từ bản cũ lên `0.5.0`:** Extension tự phát hiện lệch phiên bản backend và tự động khởi động lại backend mới khi bạn mở chat. Từ `0.4.1` trở đi, bạn có thể bấm nút **Cập nhật ngay** ngay trên banner trong panel chat.

---

## Cấu trúc dự án

| Thành phần | Nội dung |
|---|---|
| `extension/src/` | Mã nguồn TypeScript của extension: giao tiếp WebSocket/HTTP, local tools, journal, approvals, editor context và Node backend đóng gói sẵn (`extension/src/server/`) |
| `extension/media/` | Giao diện chat Webview (HTML/CSS/JS) và script đọc DOM (`browser_dom.js`) |
| `backend/` | Backend Python FastAPI dự phòng / phục vụ phát triển & kiểm thử (`backend/protocol.py`, `providers.py`, `runs.py`, `database.py`) |
| `scripts/` | Script setup, build, verify, package và deploy ra thư mục runtime bên ngoài mã nguồn |
| `tests/` & `extension/test/` | Bộ test Python (`pytest` + Playwright) và Node/Extension (`node --test`) |
| `docs/` | Tài liệu thiết kế và báo cáo kiểm thử |
| `.github/workflows/release.yml` | GitHub Actions tự động kiểm thử, đóng gói `.vsix`, tạo `SHA256SUMS.txt` và phát hành Release khi push tag `v*` |
| `CHANGELOG.md` & `LICENSE` | Lịch sử phiên bản và giấy phép MIT |

---

## Phát triển từ mã nguồn

Yêu cầu: Windows/macOS/Linux, Node.js `>= 22`, Python `>= 3.12` (nếu chạy bộ test Python backend).

Toàn bộ dependency (`node_modules`, `.venv`, `dist`, `artifacts`, cache và log) được đặt tự động **bên ngoài thư mục mã nguồn** tại `<tên-thư-mục>-runtime` (có thể ghi đè qua biến môi trường `MUSE_AGENT_DEV_HOME`).

```powershell
# Kiểm tra cú pháp JS, TypeScript typecheck, test Extension & test Python/Playwright
node scripts/dev.cjs verify

# Đóng gói VSIX ra thư mục runtime (artifacts/)
node scripts/dev.cjs package

# Đóng gói và cài trực tiếp vào VS Code trên máy
node scripts/dev.cjs deploy
```

Hoặc chạy riêng trên Windows:
- `.\scripts\setup.ps1` — tạo Python `.venv` ngoài mã nguồn, cài dependency + Playwright Chromium, đóng gói VSIX.
- `.\scripts\install-extension.ps1` — cài VSIX vào VS Code local.
- `.\scripts\start-backend.ps1` / `.\scripts\stop-backend.ps1` — bật/tắt Python backend thủ công.

---

## Quy trình phát hành phiên bản mới (Releases)

1. Cập nhật số phiên bản ở `extension/package.json`, `extension/package-lock.json`, `extension/src/server/app.ts` và `backend/app.py`.
2. Cập nhật `CHANGELOG.md`, `extension/README.md` và bảng tải ở đầu `README.md`.
3. Chạy kiểm thử toàn bộ:
   ```powershell
   node scripts/dev.cjs verify
   ```
4. Commit, gắn tag `vX.Y.Z` và đẩy lên GitHub:
   ```powershell
   git tag -a vX.Y.Z -m "Muse Agent vX.Y.Z"
   git push origin main --follow-tags
   ```
   Workflow [`.github/workflows/release.yml`](./.github/workflows/release.yml) sẽ tự động chạy `typecheck`, `test`, `package`, tạo `SHA256SUMS.txt` và đính kèm file `.vsix` lên GitHub Releases.

---

## Muse Browser & Công cụ của Agent

- **Mặc định cấu hình cho `muse.ai`:** `https://muse.ai/thread/new`, `textarea[aria-label="Message"]`, `button[aria-label="Send"]`, `[data-message-role="assistant"] [data-hatch-assistant-message-body]`, `button[aria-label="Stop"]`. Khi giao diện thay đổi, có thể chỉnh trực tiếp trong mục **Cấu hình Muse** trên panel.
- **Các công cụ local:**
  - Chỉ-đọc (có thể batch tối đa 6 lệnh qua `"type":"tools"`): `list_files`, `read_file`, `search`.
  - Ghi file & terminal (luôn gọi đơn lẻ qua `"type":"tool"`): `edit_file`, `write_file`, `run_command`.
- **Dữ liệu local & Bảo mật:**
  - Backend chỉ lắng nghe trên loopback `127.0.0.1`, xác thực bằng Bearer token lưu tại `%LOCALAPPDATA%\MuseAgent\auth-token` (Windows) / `~/.local/share/MuseAgent/auth-token` (Linux) / `~/Library/Application Support/MuseAgent/auth-token` (macOS).
  - File tools giới hạn trong workspace, tôn trọng `.gitignore`/`.museignore`, chặn truy cập `.git`, `.env`, private keys và kiểm tra SHA-256 trước khi sửa file.
  - Phiên đăng nhập Muse lưu trong profile trình duyệt riêng (`browser-profile\`), không export cookie hay token ra ngoài.
- **Giới hạn hiện tại:** Đọc/ghi file UTF-8 tối đa 200KB, timeout lệnh tối đa 300s, một tác vụ Muse Browser tại một thời điểm, hỗ trợ VS Code Desktop local.
