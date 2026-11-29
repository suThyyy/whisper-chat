# p2-app — phần app còn thiếu của Lát 1 và Lát 3 (antigravity)

Repo: D:\ForIntern\WhisperChat-Ctere1 (nhánh làm việc feat/extras-p2). Cùng thư mục còn worker SERVER (server/) và worker INFRA (infra/, plugins/, compose.yaml, app.config.js, security-demo/). Bạn CHỈ làm src/ và tests/client/.

Đọc trước: contracts/openapi.yaml (/auth/reauth, /devices, /sessions, /sessions/{sessionId}, /devices/{deviceId}, /devices/{deviceId}/push-token, /presence, /admin/audit, /admin/users/{userId}/disable; socket event presence.changed, session.revoked trong contracts/socket-events.schema.json), docs/handover/L1-Hai.md và L3-Quan.md mục "CÒN LẠI", src/App.js, src/contexts/AuthenticatedUserContext.js, src/platform/security/, src/api/authApi.js (httpClient), src/realtime/socketClient.js, src/screens/Settings.js, Account.js, ChatHeader (src/components/ChatHeader.js).

## Việc (theo thứ tự; cắt từ dưới lên nếu quá lâu)
1. Khóa sinh trắc (S7): src/screens/LockScreen.js + logic trong src/platform/security/ dùng expo-local-authentication: khi mở app lạnh hoặc quay lại sau >30s ở nền → yêu cầu sinh trắc; Hủy/không có sinh trắc → không hiện nội dung (fail-closed, cho đăng xuất); khi vào nền thì che nội dung ngay.
2. Chống chụp màn hình: gọi usePreventScreenCapture (expo-screen-capture) ở gốc App.js cho toàn app.
3. Thiết bị & phiên (F8): src/screens/Devices.js — danh sách thiết bị và phiên của mình, thu hồi phiên/thiết bị; khi nhận session.revoked hoặc bị 401 không refresh được → đăng xuất về Login. Lối vào từ Settings.
4. Presence (F6): hiển thị Online/Offline ở ChatHeader và danh sách bạn bè dựa trên GET /presence + sự kiện presence.changed.
5. Màn Admin (S8): src/screens/Admin.js — chỉ hiện lối vào ở Settings khi user.globalRole === 'admin'; xem audit log, khóa user (yêu cầu reauth: nhập lại mật khẩu → POST /auth/reauth).
6. Push token: sau đăng nhập, lấy Expo push token (expo-notifications) và PUT /devices/{deviceId}/push-token; logout → DELETE. Lỗi (không có credentials FCM) thì bỏ qua yên lặng, không chặn app.
7. Account.js: đổi mật khẩu/xóa tài khoản vẫn "Chưa hỗ trợ" nếu server chưa có route — không làm.
8. Đăng ký route mới (LockScreen, Devices, Admin) trong src/App.js.
9. Test jest tests/client/p2-*.test.js: lock fail-closed khi hủy; Devices gọi đúng route và đăng xuất khi session.revoked; Admin ẩn với user thường; push token lỗi không chặn đăng nhập.

## ĐƯỢC sửa
src/** (trừ src/security/ và src/services/l2*.js, src/realtime/l2ChatRuntime.js), tests/client/p2-*. KHÔNG sửa server/, contracts/, plugins/, app.config.js, package.json.

## Xong khi
`npx jest --runInBand tests/client tests/regression` exit 0; `npm run lint` exit 0. Báo cáo: màn/chức năng đã làm, lệnh + exit code, phần cắt, phần chưa chạy trên thiết bị.

## Luật chung
- Lệnh chạy foreground, timeout ≤5 phút; KHÔNG kết thúc lượt khi lệnh còn chạy nền; chỉ kết thúc bằng worker_done (hoặc ask).
- KHÔNG npm ci/npm install, KHÔNG thêm dependency. KHÔNG git commit/push/branch/checkout/stash.
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author. Không log token/khóa. Comment ít.
- Báo cáo trung thực.
