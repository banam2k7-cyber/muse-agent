# Kết quả nâng cấp Muse Agent 0.2.0

Ngày kiểm tra: 08/10/2026. Backend đang chạy tại http://127.0.0.1:8766, protocol 2. VSIX đã cài: local-muse.muse-agent-trial@0.2.0. Cửa sổ VS Code đang mở cần **Developer: Reload Window** để nạp bản mới.

## Đã triển khai

- SQLite migrate giữ bảng lịch sử, thêm runs/run_events/tool_calls; run manager sống độc lập socket. Submission trùng trả cùng run, event có cursor và tool result có ACK.
- Một executor lease/run; workspace canonical. Tool ID/fingerprint kiểm tra cả hai đầu. Journal lưu/fsync trước side effect và lưu kết quả trước gửi; nhận trùng trả cache. Server đã ghi started nhưng journal mất thì không chạy lại. Command crash cần reconciliation; file có thể đối chiếu hash.
- Heartbeat/control độc lập tool; reconnect 0,5–15 giây có jitter, resume theo run/cursor. Mất socket không hủy lệnh đang chạy. Đóng panel detach, 90 giây không executor thì pause. Stop khi offline được gửi lại sau reconnect. State/session/draft theo workspace, webview serializer và getState/setState.
- Muse xác nhận user message có delivery ID, lọc response mới và request ID, giữ JSON escapes bằng pre code. Schema args riêng; tối đa một lần format repair trước hành động. Trạng thái gửi chưa rõ không tự click Send lại.
- Thread URL + cursor sự kiện tuyệt đối; context tăng dần, snapshot/log có giới hạn; MutationObserver với polling fallback. Tiến độ số ký tự, chỉ chạy action hoàn chỉnh. JSON hợp lệ và Stop biến mất dùng settle 0,6 giây.
- Protocol negotiation; gói VSIX giữ dependency ws; shutdown có xác thực, từ chối khi còn run. Profile/token/cổng cũ được giữ; hai session legacy đã kiểm tra vẫn tồn tại.

## Kiểm chứng

| Kiểm tra | Kết quả | Bằng chứng |
|---|---|---|
| Python: auth, migrate/state, replay/dedup, lease, browser SPA/stream/ID/repair/lost ACK, UI | 23/23 đạt | transport-python-tests.log |
| Node: file/hash/path, command timeout/Stop, durable journal, mất journal, reconnect giữa command thật, Stop offline | 10/10 đạt | transport-node-tests.log |
| Packaged Extension Host: WorkspaceEdit create/edit/save, dirty conflict, ngắt socket giữa demo command, SQLite, Muse thật ghi file + Node | Đạt, exit code 0 | transport-packaged-host.log |
| Batch Muse: 5 smoke + 5 đọc + 5 tìm + 5 liệt kê + 5 chạy Node + 5 tạo file trong folder tạm | 30/30 đạt; tool ID trùng 0 | transport-acceptance.json/log |

Batch chạy trên candidate 0.2; sau các chỉnh sửa cuối về cursor/journal/observer, kiểm thử Python/Node và packaged Muse thật được chạy lại. Journal/counter test xác nhận ngắt kết nối khi command thật chạy chỉ làm counter tăng **1**. Không suy ra exactly-once cho shell qua crash/power loss.

## Số đo

| Giai đoạn mỗi lượt model | p50 | p95 |
|---|---|---|
| Editor/gửi đến xác nhận prompt | 266 ms | 922 ms |
| Sau ACK đến thay đổi nội dung cuối quan sát được | 3375 ms | 7219 ms |
| Settle sau thay đổi nội dung cuối | 625 ms | 797 ms |
| Tổng mỗi lượt | 4500 ms | 8094 ms |

Fixture history dài: full history 74314 ký tự, delta 6121 ký tự, giảm **91.76%**. Đây là fixture tương đương về dữ liệu mới, không phải mức giảm cố định cho mọi dự án. Mã cũ đợi ổn định mặc định 4 giây; không có benchmark end-to-end trước nâng cấp để khẳng định tổng thời gian nhanh hơn bao nhiêu. Working set backend lúc rảnh trước khi mở browser: khoảng 47,5 MB, chưa phải số đo peak cả Chromium/VS Code.

## Giới hạn và kết quả chưa đạt

Lượt smoke đầu trước khi đổi cách mô tả response format bị Muse từ chối “đóng vai agent”; không chạy công cụ và dừng batch. Bằng chứng giữ tại transport-acceptance-first-attempt.json. Cách mô tả mới là định dạng dữ liệu cho tác vụ lập trình và batch tiếp theo đạt 30/30; model vẫn có thể từ chối hoặc trả JSON sai trong tương lai. Browser phụ thuộc DOM/login/tài khoản; không có API chính thức được bổ sung.

Backend restart hoặc công cụ có kết quả chưa rõ dừng ở needs_reconciliation. Kiểm tra dữ liệu/output rồi mới yêu cầu mới; không tự push/cài lại. Chưa nghiệm thu cài thư viện hoặc GitHub push thật. Remote SSH/WSL/Codespaces chưa hỗ trợ. Hiện streaming hiển thị số ký tự/tiến độ, chưa render nội dung partial của model.

## Artifact

VSIX: muse-agent-trial-0.2.0.vsix

SHA-256: `a45236a6c3dd9cc1757acfa995cd17e21d8da7efa332fa09c825fd3dff9f4488`

Backup source 0.1: source-0.1-backup.zip (không chứa profile/token/venv/node_modules). Khi rollback backend, cần chú ý schema sessions đã có cột mới; không dùng INSERT không liệt kê cột của mã 0.1 cũ trên DB đã migrate. Không rollback lịch sử tự động.
