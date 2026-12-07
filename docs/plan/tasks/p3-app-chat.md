# p3-app-chat: hoàn thiện Lát 2 phía app
Đọc: src/security/API.md, src/services/{l2KeyDirectory,l2Session,attachmentService,chatMessageService}.js, src/realtime/l2ChatRuntime.js, src/components/SafetyNumber.js, src/screens/{Chat,Chats,ChatInfo}.js, src/platform/security/authSigning.js, docs/plan/02-final-plan.md mục 5.
## Việc
1. l2KeyDirectory: lưu pin khóa TOFU qua lần khởi động lại, theo từng UID, niêm phong AES-GCM như outbox; dữ liệu hỏng thì fail-closed/cảnh báo, KHÔNG âm thầm tin lại từ đầu. Trạng thái "đã xác minh" cũng lưu và tự mất khi khóa đổi.
2. Verify bundleSignature của mọi thiết bị trong roster (định dạng device-bundle/v1 trong authSigning.js) trước khi pin hoặc gửi; sai thì từ chối.
3. QR safety number: vẽ bằng qrcode-generator (ma trận View), quét bằng expo-camera trong màn SafetyNumber; khớp thì đánh dấu đã xác minh, lệch thì cảnh báo đỏ. Từ chối quyền camera thì vẫn so bằng số.
4. Gửi lại tệp bị lỗi giữa chừng (idempotent, không để plaintext trên đĩa dạng rõ).
5. Số tin chưa đọc thật trong UnreadMessagesContext và badge (POST /chats/:id/read khi mở chat, theo contract).
6. Nhóm: ChatInfo thêm chuyển owner và giải tán (reauth bằng mật khẩu).
7. Gỡ code Firebase không còn được dùng (chatService, userService, config/firebase, phần legacy trong chatMessageService, test hồi quy chỉ kiểm code đã gỡ) sau khi grep chắc chắn không còn import; liệt kê từng file xóa. KHÔNG đụng google-services/expo-notifications.
## ĐƯỢC sửa
src/services/**, src/realtime/**, src/config/firebase.js, src/contexts/UnreadMessagesContext.js, src/api/{messagesApi,filesApi,groupsApi}.js, src/components/{Chat*,SafetyNumber*}.js, src/screens/{Chat,Chats,ChatInfo,Group}.js, tests/client/** trừ auth-* và p3-account-*, tests/regression/**. KHÔNG sửa src/security/, package.json, app.config.js, src/App.js.
## Xong khi
npx jest --runInBand tests/client tests/regression tests/security exit 0 (trừ lỗi đang làm dở của worker khác, ghi rõ); eslint file của bạn 0 lỗi. Test: pin còn sau restart, pin bị sửa 1 byte, khóa đổi sau xác minh, bundleSignature sai, QR lệch, gửi lại tệp.

## Luật chung
- Repo D:\ForIntern\WhisperChat-Ctere1, nhánh feat/final-p3, DÙNG CHUNG với 3 worker khác (p3-server, p3-app-account, p3-app-chat, p3-demos). CHỈ sửa file trong ĐƯỢC sửa; lỗi ở file người khác thì ghi vào báo cáo. Thiếu gì thì ask.
- Lệnh chạy FOREGROUND, có timeout; KHÔNG kết thúc lượt khi lệnh còn chạy nền. Chỉ kết thúc bằng worker_done (kèm lệnh + exit code) hoặc ask.
- KHÔNG npm ci/install, không thêm dependency (expo-camera, expo-device, qrcode-generator đã cài). KHÔNG git commit/push/branch/checkout/stash/reset/clean. KHÔNG docker prune, compose down -v, xóa image/volume.
- Container Postgres test: tên riêng wc-<task>, --rm --tmpfs, cổng riêng, dừng khi xong. Không đụng dữ liệu DB demo trừ khi spec nói rõ.
- KHÔNG ghi Claude/AI/agent là tác giả hay co-author. Không log/in mật khẩu, khóa, token, plaintext. Lỗi xác thực trả thông báo chung, fail-closed. Comment ít.
- Không làm yếu hay xóa test/kiểm tra bảo mật để cho xanh. Báo trung thực phần test thật, phần chưa chạy, phần cắt.
