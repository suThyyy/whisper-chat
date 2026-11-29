# l2-ui-chat — nối UI chat 1-1/nhóm với E2EE (claude)
Mục tiêu: checkpoint tối 26/11 "chat 1-1 E2EE giữa 2 máy" (demo B1, B2, B4 trong docs/plan/04-team-split-and-demo.md mục 4.2). Thay luồng Firebase trong màn hình chat bằng client Lát 2 đã có.
Đã có (đọc trước): src/security/API.md (lõi wc-e2ee-v1), src/api/messagesApi.js, filesApi.js, src/realtime/socketClient.js, syncApi.js, src/services/chatMessageService.js (outbox mã hóa), contracts/ v1.1.0 (xem CHANGELOG: GET tin đã thu hồi trả RecalledMessage {seq,createdAt,recalledAt,recallControl}).
Việc:
1. src/screens/Chat.js, Chats.js, src/components/Chat* (ChatHeader, ChatMenu, có thể thêm file Chat*.js mới): gửi tin văn bản qua outbox → encryptMessage với roster lấy từ GET /chats/:id/roster; nhận tin qua inbox.changed + /sync → GET envelope → decryptMessage; hiển thị bằng GiftedChat; lịch sử phân trang (cursor, ≤50/lần, cuộn tải thêm, không trùng/thiếu). Chats.js: danh sách chat từ GET /chats (API của Quân — chưa có thì dùng fixture theo contract qua 1 adapter dễ thay).
2. Tin xác thực lỗi (chữ ký/GCM/schema) → bong bóng "Không xác thực được tin nhắn", KHÔNG hiển thị nội dung rác, không log chi tiết.
3. src/api/messagesApi.js: xử lý dạng RecalledMessage; trước khi đánh dấu thu hồi phải verify recallControl bằng src/security (chữ ký người gửi gốc, đúng chatId/messageId); sai → bỏ qua và coi như lỗi xác thực.
4. Không giữ plaintext đã giải mã ở AsyncStorage dạng rõ (cache nếu có phải mã hóa như outbox); không log plaintext/khóa.
Phụ thuộc/stub: access token, device keys, uid/deviceId (Hải) — nhận qua 1 module adapter duy nhất (vd src/services/l2Session.js hoặc tiêm qua props/context của Lát 2), dùng fixture dev khi chưa có; roster/chats (Quân) — adapter riêng. KHÔNG viết thay auth/chats của họ, KHÔNG sửa src/contexts/Auth*, src/platform/security/.
Để sau (KHÔNG làm ở task này): file/ảnh UI, recall/delete/TTL UI, safety number, clipboard, tìm kiếm (task sau, cùng các file này).
ĐƯỢC sửa: src/screens/Chat.js, src/screens/Chats.js, src/components/Chat*, src/api/messages*, src/services/chatMessageService.js, file adapter mới của Lát 2 trong src/services/ hoặc src/realtime/, tests/client/*. KHÔNG sửa src/security/ (cần đổi thì ask), package.json, server/.
Xong khi: `npm test` và `npm run lint` exit 0; test jest cho: nhận envelope hợp lệ → hiển thị đúng; envelope bị sửa 1 byte → "Không xác thực được tin nhắn"; recallControl giả/sai chữ ký → không thu hồi; phân trang không trùng. Nêu rõ phần nào CHƯA chạy được trên thiết bị (cần gateway có auth/chats thật).
CẤM (áp dụng mọi task Lát 2):
- KHÔNG git commit/push/branch (LEAD commit sau review).
- KHÔNG xóa dữ liệu ngoài repo (cache, Recycle Bin, Docker prune...). Thiếu dung lượng (ổ D rất ít chỗ) thì `ask`.
- KHÔNG chạy server phụ trên cổng 8443 (gateway thật dùng).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author trong code, commit, docs.
- Không log plaintext/khóa/token; không fallback plaintext khi giải mã lỗi.
- Không sửa vùng của Hải (auth, sessions, devices, users, rate-limit, audit, platform/security, screens Login/SignUp/Profile/Account/Devices/LockScreen) và Quân (friends, groups, chats, policy, presence, push, admin, plugins/, Caddyfile, screens Users/Friends/Group*/ChatInfo/Admin/Settings). contracts/ đã đóng băng: muốn đổi thì `ask`.
- Báo lỗi trung thực: phần nào đã chạy test thật, phần nào suy luận. Nêu rõ lệnh + exit code.
- Đọc docs/plan/02-final-plan.md (mục 4, 5, 6) và contracts/ trước khi làm.
