# p2-server — phần server còn thiếu của Lát 1 và Lát 3 (antigravity)

Repo: D:\ForIntern\WhisperChat-Ctere1 (nhánh làm việc feat/extras-p2; đã có Lát 1, 2, 3 ưu tiên 1). Cùng thư mục còn worker APP (src/, tests/client/) và worker INFRA (infra/, plugins/, compose.yaml, security-demo/). Bạn CHỈ làm server/.

Đọc trước: contracts/openapi.yaml (paths /auth/reauth, /devices, /sessions, /sessions/{sessionId}, /devices/{deviceId}, /devices/{deviceId}/push-token, /presence, /admin/audit, /admin/users/{userId}/disable), docs/plan/02-final-plan.md mục 3 (phiên, revoke ≤1s, ma trận quyền admin) và mục 6 (rate limit), docs/handover/L1-Hai.md và docs/handover/L3-Quan.md mục "CÒN LẠI", server/src/app.ts, server/src/auth/, sessions/, devices/, rate-limit/, chats/, events/outbox.ts.

## Việc (theo thứ tự; cắt từ dưới lên nếu quá lâu)
1. POST /auth/reauth (password + proof, không mở sid mới, đánh dấu recent-auth ≤5 phút) và truyền reauth verifier vào registerAccessSlice trong app.ts (mở transfer-owner/dissolve).
2. GET /devices, GET /sessions, DELETE /sessions/{sessionId}, DELETE /devices/{deviceId}: chỉ của chính mình; thu hồi = commit DB trước rồi ngắt socket gắn sid/did qua SessionSocketRegistry (≤1s); thu hồi device vô hiệu mọi session của device.
3. Rate limit cho route Lát 3 (users search, friend-requests, blocks, chats, groups, invites) theo bảng mục 6, dùng server/src/rate-limit sẵn có; trả 429 + Retry-After.
4. Presence: server/src/presence/ — online khi có ≥1 socket đã xác thực; phát `presence.changed` {userId, online, lastSeen} CHỈ cho bạn bè đã accepted / thành viên chung chat; grace 10s khi disconnect; GET /presence?userIds= (≤10, kiểm quyền từng target). pingInterval/pingTimeout 10s.
5. Admin: server/src/admin/ — GET /admin/audit (globalRole=admin đọc từ DB, không tin JWT), POST /admin/users/{userId}/disable (cần recent reauth; thu hồi mọi session + ngắt socket; không tự khóa admin duy nhất); user thường → 403. Script seed admin bằng CLI `server/scripts/make-admin.mjs <email>` (không có route công khai).
6. Push: PUT/DELETE /devices/{deviceId}/push-token (thiết bị của mình) và handler outbox job PUSH_MESSAGE_JOB + push.recall gửi qua expo-server-sdk payload CHUNG "Có tin nhắn mới" (không nội dung, không chatId lộ tên); không có token/credentials thì bỏ qua an toàn, không lỗi.
7. Test vitest cho từng mục (server/test/p2-*.test.ts): reauth; liệt kê/thu hồi session → socket bị ngắt và access cũ bị từ chối; 429 trên route Lát 3; presence chỉ tới bạn bè; admin 403 cho user thường, disable → user bị đăng xuất; push payload không chứa nội dung.

## ĐƯỢC sửa
server/src/** (kể cả app.ts), server/test/p2-*.test.ts, server/scripts/make-admin.mjs. KHÔNG sửa contracts/, prisma schema (thiếu gì → ask), src/, infra/, compose.yaml.

## Xong khi
`cd server && npm test` exit 0, `npm run lint` exit 0, `npm run build` exit 0. Báo cáo: route đã làm, lệnh + exit code, phần cắt.

## Luật chung
- Lệnh chạy foreground, timeout ≤5 phút; KHÔNG kết thúc lượt khi lệnh còn chạy nền; chỉ kết thúc bằng worker_done (hoặc ask khi bị chặn).
- KHÔNG npm ci/npm install, KHÔNG thêm dependency. KHÔNG git commit/push/branch/checkout/stash. KHÔNG chạy server trên cổng 8443.
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author. Không log token/khóa/mật khẩu. Comment ít.
- Báo cáo trung thực.
