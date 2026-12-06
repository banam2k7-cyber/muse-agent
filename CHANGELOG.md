# Lịch sử phiên bản (Changelog)

Mọi thay đổi đáng chú ý của **Muse Agent** được ghi lại tại đây.

## [0.5.0] - 2026-12-06

### Mới & Cải tiến
- **Đính kèm ảnh (Multimodal), Headless mode & Local OpenAI API Gateway:**
  - Hỗ trợ đính kèm ảnh (`image/png`, `jpeg`, `webp`, `gif`) trực tiếp từ chat và tải lên trình duyệt Muse.
  - Thêm chế độ chạy nền (**Headless**) tùy chọn trong Cấu hình Muse.
  - Mở local OpenAI-compatible API gateway (`/v1/models`, `/v1/chat/completions`, hỗ trợ cả streaming SSE và non-stream) trên cả Node và Python backend.
- **Agentic Workflow lớp 1 (`Plan → Execute → Verify`):**
  - Tách state machine workflow ra module riêng đồng bộ 2 server (`extension/src/server/workflow.ts` và `backend/workflow.py`), lưu trạng thái pha vào SQLite/Store.
  - Bổ sung giao diện Plan Card, thanh trạng thái workflow và lệnh `/workflow` để lập kế hoạch trước khi thực thi và tự kiểm tra sau khi sửa code.
- **Nâng cấp Harness cho phiên lập trình dài:**
  - **Auto-diagnostics:** Tự động thu thập lỗi/cảnh báo mới từ Language Server sau mỗi lần `write_file`/`edit_file` và đính kèm ngay vào `tool_result`.
  - **`read_file` theo khoảng dòng & ngữ cảnh `edit_file` trượt:** Hỗ trợ `start_line`/`end_line` (1-based inclusive, vẫn trả `sha256` toàn file + `total_lines`), đồng thời trả `nearby_snippet`/`hint_start_line`/`hint_end_line`/`match_lines`/`current_sha256` khi `edit_file` không khớp hoặc khớp nhiều chỗ.
  - **Auto-compaction:** Tự động nén lịch sử thông minh (`<compacted_history>` khi bootstrap phiên dài và `<memory_refresh>` định kỳ mỗi 16 lượt) ở cả Node và Python, bảo toàn mục tiêu, `<project_instructions>` và `sha256` file mới nhất.

## [0.4.3] - 2026-12-05

### Mới & Cải tiến
- **Giới hạn bước linh hoạt theo chế độ & cấu hình trực tiếp:**
  - Nâng mặc định số bước theo từng chế độ làm việc: **Chat = 10**, **Edit = 20**, **Agent/Turbo = 30** (trần tối đa **50 bước** ở cả Node backend và Python backend).
  - Thêm cấu hình **`museAgent.maxSteps`** (`0..50`, mặc định `0` = tự động theo chế độ) và ô chỉnh **Số bước tối đa mỗi lượt** trực tiếp ngay trong bảng ⚙️ **Cấu hình Muse** trên sidebar, đồng bộ 2 chiều với VS Code Settings (tôn trọng scope Workspace nếu workspace có cấu hình riêng).
- **Checkpoint tạm dừng & nút "Tiếp tục" khi chạm giới hạn bước:**
  - Thay lỗi đỏ cứng khi hết bước bằng sự kiện `step_limit` kết thúc sạch ở trạng thái `completed`, hiển thị thẻ checkpoint trung tính kèm nút **Tiếp tục** ngay trong khung chat để chạy tiếp trên cùng session chỉ với 1 click.
  - Ghi nhận và khôi phục chính xác trạng thái `Đã tiếp tục.` / `Đã bỏ qua.` sau khi tải lại webview hoặc mở lại từ lịch sử hội thoại.

## [0.4.2] - 2026-12-04

### Mới
- **Thông báo bản mới & Cập nhật 1-click trong panel chat:**
  - Tự động kiểm tra bản phát hành mới từ GitHub Releases (`banam2k7-cyber/muse-agent`) với cache 6 giờ + `ETag` (`If-None-Match`) và tự fallback sang `/releases/latest` khi GitHub API bị giới hạn tần suất.
  - Hiển thị banner ngay dưới header panel chat kèm nút **Cập nhật ngay**, **Xem thay đổi**, **Bỏ qua** và thanh tiến trình khi tải/kiểm tra SHA-256/cài đặt.
  - Chỉ tải từ các host GitHub tin cậy qua HTTPS, đối chiếu toàn vẹn **SHA-256** theo `SHA256SUMS.txt` trước khi cài `.vsix` trực tiếp bằng VS Code API, và chặn cập nhật khi agent đang chạy tác vụ.
  - Sau khi cài xong `.vsix`, hiển thị nút **Tải lại ngay** / **Để sau**; nếu tải hoặc cài thất bại, tự hiển thị nút fallback **Mở GitHub Releases** trên trình duyệt.
  - Thêm lệnh **`Muse Agent: Kiểm tra cập nhật`** (`museAgent.checkUpdates`), nút **Kiểm tra cập nhật** trong mục Cấu hình Muse và setting `museAgent.autoCheckUpdates`.

## [0.4.1] - 2026-11-29

### Sửa lỗi & Cải tiến
- **Khắc phục lỗi gộp `run_command` vào `"type": "tools"`:**
  - Làm rõ trong system prompt (`agent`) và `mode_upgrade` rằng `"type": "tools"` chỉ chấp nhận `list_files`, `read_file`, `search`; `run_command` (kể cả `git diff`/`git status`), `edit_file` và `write_file` luôn phải gọi riêng qua `"type": "tool"`.
  - Bổ sung `formatRepairHint` / `format_repair_hint` để gửi kèm `Reason:` cụ thể khi lượt trả lời bị từ chối, giúp Muse tự sửa đúng lỗi ở lần thử lại mà không dán lại toàn bộ khung `<role>...<constraints>`.
- **Đồng bộ phiên bản `0.4.1`:** Cập nhật đồng bộ ở extension, Node backend và Python backend để khi nâng cấp từ `0.4.0` lên `0.4.1`, extension tự nhận biết và khởi động lại tiến trình backend cũ.
- **Gia cố bảo mật & an toàn công cụ:** Kiểm tra lại `SKIP`, `secretName` và `.gitignore`/`.museignore` trên đường dẫn `realpath()` thực tế; chặn dangling symlink trỏ ra ngoài workspace; chuẩn hóa PowerShell backtick và siết rule phát hiện lệnh/tệp nguy hiểm; kiểm tra `isDangerous()` phía host trước khi auto-approve và giữ nguyên trạng thái hủy/hành động trong `journal`.
- **Tối ưu độ bền Backend (Node & Python):** Sửa lỗi busy-spin 100% CPU trên `rt.result`, thêm lease gắn kết (`attach`) độc quyền kèm mã `executor_busy` để `reconnect()` nối lại an toàn không mất checkpoint, TTL cho run tạm dừng, khóa ghi `auth-token` (`0o600` atomic) / `save_browser()`, dọn dẹp tiến trình con Playwright tránh rò rỉ, và xử lý đầy đủ lỗi HTTP/WebSocket.
- **Cải thiện Webview UI/UX & Accessibility:** Giữ `savedMessages` và prompt retry trên error card khi reload, giữ chiều cao dòng trống trong diff preview, đồng bộ trạng thái `#stop`/`#send`/`#resume`, hỗ trợ `restore_prompt`/`undo_failed`, tối ưu smart-scroll/DOM pruning, `:focus-visible`, phím `Escape`, responsive sidebar hẹp và siết CSP.
- **Sửa lỗi CI/CD (`release.yml` & `dev.cjs`):** Đặt `MUSE_AGENT_DEV_HOME` ở cấp job CI, kiểm tra khớp tag/phiên bản, bổ sung `pytest` vào CI và kiểm tra cú pháp `browser_dom.js` parity.

## [0.4.0] - 2026-11-28

### Mới
- **Cài 1 file `.vsix` dùng ngay:** Đóng gói sẵn Node backend (`dist/server/`) và `playwright-core` ngay trong VSIX; không cần clone source hay cài Python riêng trên máy người dùng cuối.
- **Tự nhận diện trình duyệt:** Tự tìm Chrome, Microsoft Edge hoặc Playwright Chromium có sẵn trên máy để mở Muse Browser.

## [0.3.1] - 2026-10-08

### Cải tiến
- Tách toàn bộ dependency, Python `.venv`, output build và artifacts sang thư mục runtime bên ngoài mã nguồn (`<project>-runtime`).
- File tools tôn trọng `.gitignore` và `.museignore` tại gốc workspace.

## [0.3.0] - 2026-10-08

### Cải tiến
- Chuyển mã nguồn extension sang TypeScript strict (`extension/src/*.ts`).
- Hỗ trợ Demo đa ngôn ngữ (Python, TypeScript, JavaScript) và nhiều loại dự án văn bản.

## [0.2.0] - 2026-10-08

### Mới
- Bổ sung run ID, lưu sự kiện SQLite và ACK, heartbeat/reconnect, journal chống chạy lặp, khôi phục tác vụ theo workspace và protocol version 2.
