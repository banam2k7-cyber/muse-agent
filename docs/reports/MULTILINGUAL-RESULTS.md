# Muse Agent 0.3.0: TypeScript và nhiều ngôn ngữ

Ngày 08/10/2026. VSIX 0.3.0 đã cài; backend 0.3.0/protocol 2 giữ cổng 8766, profile, token và lịch sử. Cần Developer: Reload Window trong VS Code để nạp extension mới.

## Mã nguồn

- extension/src/extension.ts, client.ts, tools.ts, journal.ts chuyển sang TypeScript; types.ts định nghĩa giao thức, tool adapter/result và kết nối.
- tsc strict + noEmitOnError. npm run build tạo dist; npm run typecheck không xuất file. VSIX main là dist/extension.js; JavaScript trong gói là output biên dịch. @types/vscode pin 1.95.0 tương ứng engines tối thiểu.
- Backend giữ Python/FastAPI, frontend HTML/CSS/JavaScript. Scripts/debug tasks xây TypeScript trước khi chạy. Các test/scripts dùng dist, packaged host dùng module từ đúng VSIX.

## Nhiều ngôn ngữ

Demo chọn Python/TypeScript/JavaScript, mặc định Python. Mỗi lựa chọn tạo file đúng đuôi và chạy runtime tương ứng. Browser dùng ngôn ngữ của dự án; hướng dẫn Muse không đổi sang JavaScript nếu người dùng không yêu cầu. File tools không lọc chỉ .js.

- Python: python muse-agent-demo.py.
- JavaScript: node muse-agent-demo.js.
- TypeScript: node --experimental-strip-types muse-agent-demo.ts, đã chạy trên Node v24.19.0 của máy này. Strip-types không kiểm tra kiểu và không hỗ trợ mọi cú pháp TS; dùng build script/compiler của dự án thật khi cần.

## Kiểm chứng

| Kiểm tra | Kết quả | Log |
|---|---|---|
| TypeScript strict build/typecheck | Đạt | npm run typecheck/build |
| Python backend + browser + giao thức + UI + 3 demo languages | 26/26 đạt | multilingual-python-tests.log |
| Node tests, gồm các bài mới Python/TS/mixed workspace và regression reconnect/journal | 13/13 đạt | multilingual-node-tests.log |
| Python bug reproduction -> hash edit -> chạy thành công | Đạt PYTHON_FIX_OK | multilingual-node-tests.log |
| TypeScript compiler phát hiện TS2322 -> sửa -> biên dịch -> Node | Đạt TYPESCRIPT_OK | multilingual-node-tests.log |
| Python đọc JSON, thực thi SQL, giữ HTML/CSS/Markdown | Đạt MIXED_PROJECT_OK | multilingual-node-tests.log |
| Packaged VSIX trong Extension Host: JS/Python/TS WorkspaceEdit -> runtime thật | Đạt, exit 0 | multilingual-packaged-host.log |
| Muse thật -> tạo muse-live-check.py bằng VS Code -> python -> final | Đạt MUSE_LIVE_PYTHON_OK, exit 0 | multilingual-packaged-host.log |

Thử nghiệm dùng workspace tạm. Hộp thoại duyệt chỉ được thay bằng auto-approve trong test adapter cho file/lệnh fixture đã định; extension cài cho người dùng vẫn yêu cầu duyệt theo mặc định. Không push GitHub, không cài compiler Java/C++/Go hay đổi profile/account. Ba ngôn ngữ thực thi đã kiểm tra là Python, JavaScript và TypeScript; khả năng đọc/sửa file văn bản không đồng nghĩa mọi compiler đã sẵn sàng.

Audit dependency runtime (omit=dev): 0 vulnerabilities. Công cụ đóng gói dev vẫn có 6 cảnh báo high từ dependency đã có trước; không đóng gói dev dependency vào VSIX.

VSIX: muse-agent-trial-0.3.0.vsix
SHA-256: `884436ae5b7662ed1c4fbbcfc0cae43b45514eff0870df1066fc049d34e7e51b`
