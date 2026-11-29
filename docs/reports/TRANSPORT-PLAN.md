# Kế hoạch cải thiện đường truyền Muse Agent

Ngày lập: 08/10/2026. Phạm vi: VS Code Extension ↔ FastAPI ↔ Playwright ↔ giao diện Muse. Đã triển khai bản 0.2.0; xem kết quả và giới hạn nghiệm thu tại `artifacts/TRANSPORT-RESULTS.md`.

## Mục tiêu

1. Không mất tác vụ chỉ vì kết nối local bị gián đoạn ngắn.
2. Không gửi lại prompt hoặc chạy lại lệnh khi chưa biết lần trước đã thực hiện hay chưa.
3. Ghép đúng yêu cầu với đúng câu trả lời, kể cả hai câu trả lời có nội dung giống nhau.
4. Giảm dữ liệu gửi lặp lại và thời gian chờ sau khi Muse đã trả xong.
5. Hiển thị rõ đang kết nối, đang chờ Muse, đang chờ bạn duyệt hay cần đăng nhập lại.

## Những gì đã kiểm tra trong mã hiện tại

| Vị trí | Hiện trạng | Hệ quả |
|---|---|---|
| `extension/src/client.js` | Socket đóng gọi `finish()`, abort công cụ; không reconnect | Mất kết nối kết thúc tác vụ |
| `backend/app.py` | Run task được tạo và hủy trong vòng đời WebSocket | Không thể gắn lại vào tác vụ đang chạy |
| `backend/providers.py` | Theo dõi số phần tử và văn bản câu trả lời cuối cùng | Dễ nhầm khi DOM thay đổi, virtualize hoặc câu trả lời giống nhau |
| `backend/config.py` | Đợi nội dung ổn định mặc định 4 giây; polling 400ms | Có độ trễ bổ sung ở mỗi lượt trả lời |
| `backend/providers.py` | Mỗi bước gửi system prompt và toàn bộ history; giới hạn 100.000 ký tự | Dữ liệu tăng theo hội thoại; dễ hết giới hạn |
| `backend/protocol.py` | Envelope có schema, nhưng args là dict chung | Lỗi đối số chỉ được phát hiện khi tới extension |
| `backend/database.py` | Lưu lịch sử nhưng chưa có run state, event replay hay tool execution journal | Không phân biệt được tác vụ đang chờ, đã chạy hoặc không rõ kết quả |
| `extension/src/extension.js` | Đóng panel dừng run; session đang chọn chỉ ở RAM | Reload/đóng panel không phục hồi tác vụ |

Luồng Muse thật tạo file và chạy Node đã đạt trong `artifacts/muse-live-test.log`. Chưa có benchmark tỷ lệ lỗi hay độ trễ; cần đo trước khi khẳng định cải thiện.

## Kiến trúc đích

```mermaid
flowchart TD
  E[VS Code Extension: UI + công cụ local] <--> W[WebSocket: heartbeat, ACK, reconnect]
  W <--> R[Run manager: trạng thái tác vụ]
  R <--> D[SQLite: runs, events, tool calls]
  R <--> B[Muse Browser adapter: gửi và xác nhận lượt chat]
  B <--> M[Giao diện Muse trong Chromium riêng]
```

Giữ backend loopback, profile đăng nhập riêng và cơ chế duyệt thao tác. Không thay đổi route/DNS hay cấu hình mạng Windows cho công việc này.

## Giai đoạn 1 — Đo và làm chắc việc gửi/nhận trên Muse (P0)

**Thay đổi:** `backend/providers.py`, `backend/config.py`; thêm `backend/browser_adapter.py`, `backend/telemetry.py`.

- Gán `request_id` cho từng lượt model. Ghi các mốc: browser ready, bắt đầu submit, xác nhận user message xuất hiện, có ký tự trả lời đầu tiên, trả lời hoàn tất, JSON hợp lệ, tool bắt đầu/kết thúc.
- Log kỹ thuật chỉ ghi ID, thời gian, trạng thái và kích thước dữ liệu; không ghi cookie, header auth hoặc toàn bộ prompt vào telemetry.
- Tách adapter thành `ensure_ready`, `submit_prompt`, `observe_reply`, `stop_generation`. Browser sống lâu; không điều hướng hai lần khi mở run mới như hiện tại.
- Xác nhận prompt đã xuất hiện thành user message trong đúng thread trước khi coi là gửi thành công. Theo dõi message ID/thuộc tính DOM đã quan sát, không chỉ `.last`, số lượng hoặc thay đổi văn bản.
- Dùng request ID trong nội dung giao thức và yêu cầu model trả lại ID. Chỉ chấp nhận response thuộc lượt đang chờ.
- Kiểm tra selector chính và fallback đã kiểm chứng. Nếu khớp 0/nhiều phần tử hoặc không xác định được response, dừng với lỗi rõ ràng; không chọn ngẫu nhiên cả trang.
- Phân biệt: chưa đăng nhập, editor chưa sẵn sàng, chưa xác nhận gửi, đang sinh, đã hoàn tất, selector hỏng và timeout.
- Nếu chưa biết prompt đã gửi hay chưa: tìm lại user message theo request ID. Nếu vẫn không xác định được, chuyển sang `delivery_unknown`; không tự click Send lần nữa.

**Tiêu chí đạt:** test SPA tải chậm, response giống nhau, DOM reorder/virtualize, nút Send đổi trạng thái, selector mất và timeout ngay sau click. Không nhận câu trả lời cũ, không gửi prompt hai lần. Thu thập baseline độ trễ; chưa tối ưu bằng cách hạ bừa thời gian ổn định.

## Giai đoạn 2 — Giao thức hành động có kiểm tra đầy đủ (P0)

**Thay đổi:** `backend/protocol.py`, `backend/providers.py`, `extension/src/tools.js`; thêm fixture giao thức dùng chung cho Python/Node.

- Envelope có `protocol_version`, `request_id`, `type`; args dùng schema riêng cho mỗi tool. Kiểm tra kiểu, trường bắt buộc, giới hạn đường dẫn/nội dung, hash và timeout trước khi phát tool call.
- Tiếp tục yêu cầu JSON trong code block và ưu tiên đọc `pre code` để giữ ký tự escape.
- Đối tượng có ID sai, tool không hỗ trợ, đối số sai hoặc JSON chưa hoàn chỉnh không được thực thi.
- Cho phép tối đa **một lượt yêu cầu model sửa định dạng** khi JSON không hợp lệ và lượt đó chưa có hành động nào được chấp nhận. Giữ cùng request ID và ghi rõ lần sửa. Không dùng regex đoán code hay tự sửa dấu quote rồi chạy.
- Retry chỉ áp dụng cho bước đọc/đợi hoặc sửa định dạng có điều kiện. Từ chối thao tác, bấm Stop, session hết hạn và lỗi xác thực không được biến thành retry hành động.

**Tiêu chí đạt:** nội dung code có quote, newline, Unicode và backslash round-trip đúng; action sai/partial chạy 0 lần; format repair tối đa một lần; dữ liệu cùng ID nhưng khác nội dung bị từ chối.

## Giai đoạn 3 — Tác vụ bền vững và chống chạy trùng (P0, trước reconnect)

**Thay đổi:** `backend/app.py`, `backend/database.py`; thêm `backend/run_manager.py`, `extension/src/tool_journal.js`.

- Run manager sở hữu tác vụ, tách khỏi socket. Thêm SQLite tables: `runs`, `run_events`, `tool_calls`; migrate và giữ nguyên lịch sử cũ.
- Trạng thái run: queued → preparing → generating → awaiting_approval/executing → completed; các nhánh paused, cancelled, failed, needs_reconciliation.
- Mỗi submission có ID do extension tạo và được backend ACK sau khi lưu. Gửi trùng ID trả lại cùng run, không tạo run/model request mới.
- Mỗi event có `run_id` và `seq` tăng dần; lưu event quan trọng trước khi gửi. Kết quả tool có ACK sau khi backend lưu thành công.
- Mỗi tool có `tool_call_id`, fingerprint của tool/args và trạng thái persisted. Extension ghi journal trước khi thực thi; nhận lại cùng ID trả kết quả đã lưu hoặc trạng thái hiện tại, không thực thi thêm.
- Chỉ một executor lease được cấp cho một run; workspace được xác định từ đường dẫn canonical. Socket thứ hai không được tự giành quyền chạy công cụ.
- Crash sau khi đã thực thi nhưng trước khi lưu kết quả là **kết quả chưa rõ**. Đối chiếu file bằng hash khi có thể; terminal/cài dependency/Git push cần xác minh hoặc bạn quyết định tiếp. Không hứa exactly-once cho shell bằng WebSocket đơn thuần.
- Run đang sinh có thể lưu kết quả khi extension tạm offline, nhưng không phát hành động mới khi chưa có executor. Grace period dự kiến 90 giây, sau đó pause. Stop rõ ràng vẫn hủy tác vụ.
- Backend restart đánh dấu run chưa kết thúc để reconciliation; chưa tự tiếp tục các side effect.

**Tiêu chí đạt:** cắt kết nối trước/sau tool result ACK, crash trước/sau file save và command spawn, gửi trùng event/result, nối hai client. Không tự chạy lại command, không mất kết quả đã ACK, không báo thành công khi kết quả chưa rõ.

## Giai đoạn 4 — Heartbeat, reconnect và phục hồi UI (P1)

**Thay đổi:** `extension/src/client.js`, `extension/src/extension.js`, `extension/media/chat.js`, `backend/app.py`.

- Heartbeat dự kiến mỗi 10 giây; phát hiện mất liên lạc sau 30 giây. Bộ nhận control/heartbeat độc lập với việc chờ hộp thoại duyệt hoặc chạy tool.
- Reconnect có backoff 0,5 → 1 → 2 → 4 → 8 → tối đa 15 giây, có jitter. Lỗi auth/protocol không retry vô hạn.
- Resume bằng `run_id`, client/executor identity và `last_seq`; replay event thiếu, không gửi lại `start` như yêu cầu mới.
- Persist session/run đang chọn, event cursor và prompt chưa gửi theo workspace. Webview dùng `getState/setState`; extension state và journal quản lý phần tồn tại qua restart.
- Ẩn/đóng panel tách khỏi Stop: đóng chỉ detach, pause công cụ mới; bấm Stop mới cancel. Sau reload hiển thị run đang chờ và cho bạn resume/cancel.
- UI có trạng thái riêng: backend offline, đang nối lại, Muse chưa đăng nhập, đang sinh, chờ duyệt, paused hoặc kết quả chưa rõ. Không giữ badge online khi heartbeat đã mất.

**Tiêu chí đạt:** mất socket 5–30 giây rồi nối lại đúng run; event hiển thị một lần; reload phục hồi đúng workspace; Stop trong lúc reconnect vẫn hủy khi kết nối lại và không chạy tool mới.

## Giai đoạn 5 — Giảm độ trễ và dữ liệu gửi lặp lại (P1)

**Thay đổi:** browser adapter, run manager; thêm `backend/context_builder.py`.

- Lưu Muse thread URL theo session. Tiếp tục cùng thread khi profile/thread vẫn hợp lệ; session local mới vẫn tạo chat riêng.
- Gửi hướng dẫn giao thức lần đầu, các bước sau gửi kết quả tool và phần ngữ cảnh mới. Thêm ACK/sequence để xác định dữ liệu nào đã gửi.
- Khi thread mất hoặc cần tạo lại, dựng snapshot có mục tiêu, trạng thái, file/hash và các kết quả quan trọng. Không gửi bù toàn bộ lịch sử lặp lại một cách vô hạn.
- Giới hạn ngân sách context theo lượt, cắt log dư và không lặp nguyên file nếu nội dung/hash chưa đổi. Không giả vờ nhận ACK thì chắc chắn model vẫn nhớ hết ngữ cảnh.
- Theo dõi DOM thay đổi bằng observer có reattach sau navigation; polling có giới hạn làm fallback.
- Stream văn bản/progress tới VS Code tối đa khoảng 5 lần/giây. Chỉ thực thi tool sau response hoàn tất và validation, không thực thi JSON đang sinh dở.
- Chỉ thay chờ cố định 4 giây bằng khoảng settle ngắn khi đã có tín hiệu hoàn tất tin cậy, đúng request ID và JSON hợp lệ. Có test cho pause giữa chừng; không dùng network idle làm dấu hiệu model đã xong.

**Mục tiêu đo, chưa phải cam kết:** phần chờ thêm sau Muse hoàn tất thường dưới 1 giây trên máy này; giảm ít nhất 50% số ký tự gửi lại ở fixture hội thoại dài tương đương. Đo p50/p95 riêng cho model và bridge; không quy việc model trả chậm thành lỗi WebSocket.

## Giai đoạn 6 — Kiểm thử tổng thể và phát hành

- Fixture tự động: stream ngắt quãng, hai phản hồi giống nhau, sai quote/ID/schema, selector đổi, login hết hạn, duplicate tool/result, client crash, backend restart, command lâu và Stop khi chờ duyệt.
- VS Code Extension Host thật: round-trip file edit, conflict hash, journal, reconnect/resume và packaged VSIX.
- Muse thật: trước tiên 5 lượt smoke nhỏ; sau đó batch nghiệm thu tối đa 30 lượt trên workspace thử, gồm đọc/sửa/chạy. Không dùng dự án cá nhân hay tự push GitHub cho bài đo.
- Mục tiêu nghiệm thu: ít nhất 29/30 lượt hoàn tất trong điều kiện login/network ổn định; mọi failure có trạng thái chẩn đoán; **0 lần gửi/chạy trùng tự động**. Con số này chỉ đánh giá batch đã chạy, không đảm bảo tương lai.
- Đo overhead, thời gian reconnect, tỷ lệ format repair, số ký tự gửi và mức dùng bộ nhớ. Ghi baseline/after cùng cấu hình để so sánh.
- Phát hành VSIX 0.2.0 và backend tương ứng; giữ token, profile, history và cổng mặc định. Hỗ trợ negotiation version; client/backend không tương thích phải báo nâng cấp. Không migrate hoặc đổi runtime giữa run đang hoạt động.

## Thứ tự thực hiện

**1 → 2 → 3 → 4 → 5 → 6.** Ba giai đoạn đầu là điều kiện trước khi bật reconnect tự động. Giảm độ trễ phải đi sau việc xác nhận gửi/nhận và chống thực thi trùng.

Lớp API có thể bổ sung về sau nếu có endpoint hợp lệ và tài khoản được quyền dùng; cần xác minh riêng. Không coi token/cookie đăng nhập web là API key, không âm thầm đổi provider/model khi lỗi Muse. Việc chuyển sang 9Router/API không nằm trong bản nâng cấp bắt buộc này.

## Tài liệu tham chiếu

- [Playwright locators và wait](https://playwright.dev/python/docs/api/class-locator): dùng cho readiness/selector; không tự cung cấp bảo đảm giao prompt một lần.
- [Playwright page events](https://playwright.dev/python/docs/api/class-page): chẩn đoán vòng đời trang; network event không đủ xác định model hoàn tất.
- [FastAPI WebSockets](https://fastapi.tiangolo.com/advanced/websockets/): lifecycle và disconnect; reconnect/resume/ACK cần giao thức của ứng dụng.
- [VS Code webview persistence](https://code.visualstudio.com/api/extension-guides/webview#persistence): phục hồi state UI; không thay thế journal thực thi công cụ.

## Triển khai thực tế

Các phần adapter/context/telemetry nằm trong `backend/providers.py`, run manager trong `backend/runs.py`, journal trong `extension/src/journal.js`. Cấu trúc module khác tên dự kiến nhưng giữ phạm vi chức năng. Backend không suy đoán selector chưa kiểm chứng; nếu DOM không đáp ứng, báo lỗi thay vì đọc cả trang. Streaming hiện hiển thị tiến độ số ký tự; câu trả lời hoàn chỉnh mới được parse và thực thi.
