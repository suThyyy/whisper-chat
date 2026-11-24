# l2-roster-contract — thêm rosterRevision vào Roster, contract v1.2.0 (claude, cùng worker l2-ui-chat)
Owner đã duyệt: sửa blocker ROSTER_REVISION_UNAVAILABLE bằng cách đổi contract.
Việc:
1. contracts/openapi.yaml: schema Roster thêm field bắt buộc `rosterRevision` có ĐÚNG dạng mà header envelope dùng (đối chiếu contracts/e2ee-envelope.schema.json và server/src/crypto-verification — plan mục 4: {membershipVersion, userDeviceVersions:[{uid,version}]} đã sắp xếp; dùng đúng tên field mà envelope schema/server đang dùng, không đặt tên mới). Thêm vào `required`. Cập nhật fixtures trong contracts/fixtures nếu có fixture Roster.
2. contracts/CHANGELOG.md: mục 1.2.0 ngày 2026-11-24, lý do (client không dựng được rosterRevision mà server kiểm), ghi rõ đây là thay đổi cho route của Quân (GET /chats/{chatId}/roster phải trả field này). Bump info.version 1.2.0.
3. src/services/l2Chats.js: đọc field theo contract mới (bỏ đường đoán/parseDeviceVersions cũ nếu không còn cần), vẫn từ chối gửi nếu field thiếu/sai dạng. Cập nhật fixture adapter + tests/client.
4. Server: nếu server/src/messages/ports.ts hoặc fixture (server/test/message-helpers.ts, pg-fixtures.ts) có kiểu Roster/CurrentRoster thì giữ đồng bộ với contract (chỉ sửa kiểu/fixture, không đổi logic verify).
KHÔNG viết route GET /chats/:id/roster (của Quân). KHÔNG đổi e2ee-envelope.schema.json.
Xong khi: `npm test`, `npm run lint`, `npx jest --runInBand tests/contracts`, `cd server && npm test && npm run lint && npm run build` đều exit 0; báo diff contract.
Các dòng CẤM của spec gốc vẫn áp dụng (không commit, không ghi AI là tác giả, không log plaintext/khóa, ...). Bỏ qua thư mục graphify-out/ (không phải của bạn, đừng xóa).
