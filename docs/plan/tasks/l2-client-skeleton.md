# l2-client-skeleton — client api/realtime (opencode)
Mục tiêu: skeleton client theo contracts/openapi.yaml và socket-events.schema.json, chạy được với mock, chưa cần server thật.
Việc: (1) src/api/messages*.js, src/api/files*.js: client REST (Bearer token lấy từ interface getAccessToken được tiêm vào; Idempotency-Key=messageId; xử lý 200/409/ROSTER_CHANGED/429/RESYNC_REQUIRED; không log token/body). (2) src/realtime/: socket.io-client websocket-only (transports:['websocket']), auth qua handshake `auth:{accessToken,protocolVersion:1}`, reconnect + gọi /sync với cursor, dedup eventId, event.ack. (3) src/services/chatMessageService.js: khung outbox — mã hóa AES-256-GCM từng record (AAD bind uid/device/chat/message/schema, nonce ngẫu nhiên mới mỗi lần ghi, ghi atomic, hàng đợi ghi tuần tự), persist NGUYÊN envelope trước khi gửi, retry idempotent, bind uid/device; gọi lõi mật mã qua interface (src/security/ do worker khác viết — dùng stub/mock, KHÔNG tự viết crypto protocol).
Phụ thuộc/stub: token + deviceKeys (Hải) và roster (Quân) — dùng fixture từ contracts, inject qua tham số.
ĐƯỢC sửa: src/api/messages*, src/api/files*, src/realtime/, src/services/chatMessageService.js, tests/ tương ứng (tests/client/*). KHÔNG sửa package.json (thiếu dep thì `ask`; socket.io-client do worker l2-deps thêm — nếu chưa có, dùng mock).
Xong khi: `npm test` và `npm run lint` exit 0; test jest cho retry/idempotent/dedup/outbox mã hóa (sửa 1 byte record → từ chối đọc).
CẤM (áp dụng mọi task Lát 2):
- KHÔNG git commit/push/branch (LEAD commit sau review).
- KHÔNG xóa dữ liệu ngoài repo (cache, Recycle Bin, Docker prune...). Thiếu dung lượng (ổ D rất ít chỗ) thì `ask`.
- KHÔNG chạy server phụ trên cổng 8443 (gateway thật dùng).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author trong code, commit, docs.
- Không log plaintext/khóa/token; không fallback plaintext khi giải mã lỗi.
- Không sửa vùng của Hải (auth, sessions, devices, users, rate-limit, audit, platform/security, screens Login/SignUp/Profile/Account/Devices/LockScreen) và Quân (friends, groups, chats, policy, presence, push, admin, plugins/, Caddyfile, screens Users/Friends/Group*/ChatInfo/Admin/Settings). contracts/ đã đóng băng: muốn đổi thì `ask`.
- Báo lỗi trung thực: phần nào đã chạy test thật, phần nào suy luận. Nêu rõ lệnh + exit code.
- Đọc docs/plan/02-final-plan.md (mục 4, 5, 6) và contracts/ trước khi làm.

BỔ SUNG (giao lại cho claude): worker trước (opencode) đã treo giữa chừng. Đã có sẵn, chưa kiểm chứng: src/api/messagesApi.js, filesApi.js, src/realtime/socketClient.js, syncApi.js, src/services/chatMessageService.js, tests/client/. Hãy đọc, giữ phần đúng, sửa/viết lại phần sai. Dùng API thật của src/security/ (xem src/security/API.md), không stub crypto. Phải sửa: `npm run lint` (src/services/chatMessageService.js có lỗi) và tests/client/outbox.test.js (mock thiếu Constants.expoConfig.extra.apiKey). Chạy test client bằng `npx jest --runInBand tests/client`. KHÔNG sửa src/security/ và tests/security/ (nếu cần đổi thì ask). Chỉ chạy test, không `npm ci`, không đụng node_modules.
