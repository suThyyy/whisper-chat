# l2-ui-features — Lát 2: file/ảnh, thu hồi/xóa/tự hủy, xóa chat, tìm kiếm, safety number, clipboard (claude)

Bối cảnh: chat text E2EE đã nối (commit ff406f2, e3782c9). Đọc: src/security/API.md (encryptFile/decryptFile WCFILE1, createRecallControl, safetyNumber/deviceFingerprint), src/api/filesApi.js, src/api/messagesApi.js, src/screens/Chat.js, src/components/ChatMessageBubble.js, src/services/l2KeyDirectory.js, contracts/openapi.yaml v1.2.0 (uploads, attachments, recall, local delete, clear), docs/plan/02-final-plan.md mục 5 (File và control messages, Fingerprint), docs/plan/04-team-split-and-demo.md B7–B10.

## Thứ tự làm (cắt từ dưới lên nếu thiếu giờ)

1. Ảnh/tệp (F4, B7): chọn ảnh (expo-image-picker) và tệp (expo-document-picker). Ảnh: re-encode bằng expo-image-manipulator để XÓA EXIF/GPS trước khi mã hóa. Kiểm tra phía client: kích thước ≤ giới hạn server (server/src/files/constants.ts), MIME allowlist (jpeg, png, webp, pdf, txt…), đối chiếu magic bytes với MIME khai báo (file .exe đổi đuôi .jpg phải bị chặn với thông báo rõ). encryptFile → reserve → PUT → gửi tin type attachment chứa attachmentId/FK/hash/size/tên/MIME trong payload mã hóa. Nhận: tải, decryptFile, hiển thị ảnh/mở tệp từ cache với tên ngẫu nhiên, không tự lưu vào gallery.
2. Thu hồi (≤10 phút), xóa phía mình, tự hủy 60s–24h (F7, B8): menu trên bong bóng tin; thu hồi ký control bằng createRecallControl rồi POST recall; nhận recall chỉ áp dụng sau verify (đã có verifyRecalledMessage); chọn thời gian tự hủy khi soạn tin (expiresAt nằm trong header đã ký), client ẩn và xóa cache khi hết hạn.
3. Xóa cả cuộc trò chuyện phía mình (POST /chats/:id/clear) và tìm kiếm cục bộ trên tin đã giải mã trong bộ nhớ/cache của máy (không gửi từ khóa lên server) (F5, B9).
4. Safety number + QR (B10): màn `src/components/SafetyNumber*.js` hiển thị dãy số (safetyNumber) và QR; banner "khóa đã thay đổi" khi l2KeyDirectory báo TRUST_CONFLICT. Nếu không có thư viện QR sẵn trong node_modules thì chỉ làm dãy số (KHÔNG thêm dependency; ghi rõ).
5. Clipboard: sao chép tin bằng expo-clipboard, tự xóa sau 30 giây (chỉ xóa nếu nội dung clipboard vẫn là tin đã sao chép).

## ĐƯỢC sửa

src/screens/Chat.js, src/screens/Chats.js, src/components/Chat*, src/components/SafetyNumber*, src/services/chatMessageService.js, src/services/chatTimeline.js, src/services/l2KeyDirectory.js, src/realtime/l2ChatRuntime.js, src/api/messagesApi.js, src/api/filesApi.js, file mới src/services/attachment*.js, src/services/fileCheck*.js, tests/client/chat-*, tests/client/attachment-*, tests/client/filecheck-*.

KHÔNG sửa: src/security/ (cần thì ask), src/App.js, mọi thứ của Lát 1/Lát 3 (contexts/Auth*, platform/security, screens Login/SignUp/Users/Friends/Group/ChatInfo), server/.

## Xong khi

`npx jest --runInBand tests/client` exit 0 (test mới: EXIF bị xóa — kiểm theo cách gọi manipulator với tham số re-encode; .exe giả .jpg bị chặn; file round trip qua fake gateway; thu hồi giả chữ ký bị bỏ qua; tin hết hạn bị ẩn; tìm kiếm không gọi network; clipboard bị xóa sau 30s bằng fake timers); eslint các file của bạn 0 lỗi; ghi rõ phần chưa chạy trên thiết bị thật.

## Luật chung (đọc kỹ)
- Hôm nay 28/11, code ĐÓNG BĂNG 22:00. Làm theo thứ tự ưu tiên trong spec; thiếu giờ thì cắt mục cuối, báo rõ đã cắt gì. Mục tiêu báo worker_done trước 21:15.
- Worktree DÙNG CHUNG với 1 worker khác (Lát 2) đang làm song song ở thư mục khác. CHỈ sửa file trong danh sách ĐƯỢC sửa. Thấy lỗi lint/test ở file không phải của mình → không sửa, ghi vào báo cáo.
- Chạy test/lint theo phạm vi của mình: `npx jest --runInBand <đường dẫn test của mình>`, `npx eslint <file của mình>`, `cd server && npx vitest run <test của mình>`, `cd server && npx tsc -p tsconfig.json --noEmit`. Chạy `npm test` toàn bộ ở cuối, báo kết quả kể cả lỗi không phải của mình.
- KHÔNG `npm ci`/`npm install`, KHÔNG đụng node_modules, KHÔNG thêm dependency (cần → `ask`). Ổ C: chỉ còn ~8 GB.
- Postgres test: Docker Desktop có thể đang chạy; container riêng của bạn đặt tên và cổng theo spec, `--rm --tmpfs`, dừng khi xong. KHÔNG docker prune, KHÔNG xóa image/volume/container không phải của mình.
- KHÔNG git commit/push/branch/checkout/stash (LEAD lo git). KHÔNG chạy server trên cổng 8443.
- contracts/ (v1.2.0) và server/prisma/schema.prisma: KHÔNG sửa; thiếu gì → `ask`.
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author ở bất kỳ đâu (code, comment, docs).
- Không log plaintext/mật khẩu/khóa/token; không fallback plaintext; lỗi xác thực trả thông báo chung.
- Comment ít, chỉ khi lý do không tự đọc ra từ code.
- Báo cáo trung thực: lệnh đã chạy + exit code; phần nào test thật, phần nào suy luận/chưa chạy.

## Quyết định LEAD đã chốt (mã hóa tệp)
encryptFile đưa attachmentId vào AAD, nhưng server chỉ cấp attachmentId sau khi nhận ciphertextSha256. Cách đã duyệt: client mã hóa với AAD attachmentId = messageId; payload đã ký mang attachmentId thật của server để tải. Bắt buộc: (1) bên nhận tính SHA-256 của blob tải về và so với ciphertextSha256 trong payload đã ký TRƯỚC khi decryptFile, lệch → lỗi chung, không hiển thị; (2) chỉ tải đúng attachmentId trong payload đã verify; (3) mỗi tin tối đa 1 tệp; (4) test: blob bị tráo/sửa 1 byte → từ chối, payload trỏ attachmentId khác → từ chối; (5) 1 dòng comment lý do lệch plan mục 5 trong src/services/attachment*.js và ghi trong báo cáo.
