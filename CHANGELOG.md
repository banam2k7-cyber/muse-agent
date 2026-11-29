# Lịch sử phiên bản (Changelog)

Mọi thay đổi đáng chú ý của **Muse Agent** được ghi lại tại đây.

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
