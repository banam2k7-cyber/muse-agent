# Muse Agent — bản dùng thử

Chat trong VS Code, điều phối backend local (Node tích hợp sẵn hoặc FastAPI), điều khiển Muse qua Playwright và lưu lịch sử SQLite — cài 1 file `.vsix` dùng ngay.

## Mới ở 0.5.0

- **Đính kèm ảnh (Multimodal), Headless mode & Local OpenAI API Gateway:** gửi ảnh trong chat, tùy chọn chạy nền Headless và mở `/v1/models`, `/v1/chat/completions` trên cả Node và Python backend.
- **Agentic Workflow lớp 1 (`Plan → Execute → Verify`):** state machine đồng bộ Node ↔ Python (`workflow.ts`/`workflow.py`), lưu trạng thái vào SQLite, Plan Card và lệnh `/workflow`.
- **Nâng cấp Harness phiên dài:** Auto-diagnostics sau `write_file`/`edit_file`, `read_file` hỗ trợ `start_line`/`end_line` (giữ nguyên `sha256` toàn file), báo ngữ cảnh khi `edit_file` trượt và Auto-compaction (`<compacted_history>` + `<memory_refresh>` định kỳ mỗi 16 lượt).

## Mới ở 0.4.3

- Giới hạn bước mặc định theo chế độ: **Chat = 10**, **Edit = 20**, **Agent/Turbo = 30** (tối đa **50 bước**).
- Thêm cấu hình **`museAgent.maxSteps`** và ô chỉnh **Số bước tối đa mỗi lượt** ngay trong bảng ⚙️ **Cấu hình Muse** trên sidebar (đồng bộ 2 chiều với VS Code Settings).
- Khi chạm giới hạn bước, hiển thị thẻ checkpoint trung tính kèm nút **Tiếp tục** ngay trong khung chat thay vì báo lỗi đỏ.

## Mới ở 0.4.2

- Thêm banner thông báo bản mới và nút **Cập nhật ngay** ngay trong panel chat (kiểm tra từ GitHub Releases kèm xác thực `SHA256SUMS.txt`).
- Sau khi cài xong `.vsix`, hiển thị nút **Tải lại ngay** / **Để sau**; nếu cập nhật lỗi, hiển thị nút **Mở GitHub Releases** để tải thủ công.
- Thêm lệnh **`Muse Agent: Kiểm tra cập nhật`** và cấu hình `museAgent.autoCheckUpdates`.

## Mới ở 0.4.1

- Làm rõ quy tắc tách `run_command` khỏi batch `"type": "tools"` trong chế độ `agent`.
- Lượt sửa định dạng (`format-repair`) gửi kèm lý do cụ thể (`Reason:`) để Muse tự sửa chính xác, không dán lại toàn bộ khung system prompt.
- Đồng bộ version `0.4.1` giữa extension và backend để tự khởi động lại backend cũ khi nâng cấp VSIX.

## Mới ở 0.4.0

- Đóng gói sẵn Node backend trong file `.vsix` và tự nhận diện Chrome / Microsoft Edge có sẵn trên Windows/macOS/Linux; không cần cài Python hay chạy script setup trên máy người dùng.

## Mới ở 0.3.0

Mã nguồn extension chuyển sang TypeScript strict, biên dịch thành JavaScript trong dist để VS Code chạy. Backend vẫn Python. Demo có lựa chọn Python, TypeScript và JavaScript; mặc định Python. Browser giữ ngôn ngữ của dự án. File tools xử lý các file văn bản Python/TS/HTML/CSS/SQL/JSON/Markdown…; chạy cần runtime/compiler tương ứng. Demo TypeScript dùng Node strip-types, không thay thế kiểm tra kiểu bằng compiler. Bản thử đã kiểm tra Node v24.19.0, Python 3.12 và TypeScript compiler trong dev dependency.

## Mới ở 0.3.1

Dependency, Python venv, mã build và artifact nằm ở thư mục runtime ngoài mã nguồn. Trong bộ mã nguồn, dùng `node scripts/dev.cjs build` hoặc `test` từ gốc dự án; runner tự stage/build ở runtime. Script khởi động backend và cài extension dùng đường dẫn runtime này.

File tools tôn trọng `.gitignore` và `.museignore` tại gốc workspace. Cache, dependency, artifact và thư mục output build bị bỏ qua; danh sách/tìm kiếm vẫn có giới hạn. Chỉ mở thư mục mã nguồn khi dùng coding model, giữ runtime bên ngoài workspace.

## Mới ở 0.2.0

Tác vụ có ID, sự kiện SQLite và ACK; reconnect/heartbeat; journal chống chạy lặp; khôi phục tác vụ theo workspace. Đóng panel chỉ detach, **Dừng** mới cancel. Sau reload bấm **Tiếp tục tác vụ**. Command bị gián đoạn mà không rõ kết quả cần kiểm tra, không tự chạy lại. Muse dùng request ID, schema JSON, một lần sửa định dạng và context tăng dần. Backend phải cùng protocol version 2.
