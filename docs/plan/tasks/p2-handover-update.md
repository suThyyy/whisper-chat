# p2-handover-update — cập nhật docs/handover/L1-Hai.md và L3-Quan.md sau đợt 2 (antigravity)

Chỉ sửa 2 file tài liệu, KHÔNG sửa code. Repo: D:\ForIntern\WhisperChat-Ctere1.

Đợt 2 (29/11, cũng do suThyy làm giúp) đã thêm — đọc code/tài liệu thật trước khi viết:
- Lát 1 (Hải): POST /auth/reauth; GET/DELETE /devices, /sessions (thu hồi → ngắt socket ≤1s) — server/src/{auth,devices,sessions}; app: khóa sinh trắc fail-closed + che nội dung khi vào nền (src/platform/security/biometricGate.js, src/contexts/BiometricLockContext.js, src/screens/LockScreen.js), màn Thiết bị & phiên (src/screens/Devices.js, src/api/devicesApi.js), tự đăng xuất khi session.revoked; demo a (security-demo/a-bruteforce) và e (e-refresh-reuse) có --self-test; allowBackup=false qua plugins/withAndroidHardening.js.
- Lát 3 (Quân): rate limit cho route Lát 3; presence (server/src/presence, src/realtime/presenceStore.js, ChatHeader/Friends hiện Online/Offline); admin (server/src/admin, server/scripts/make-admin.mjs, src/screens/Admin.js, GET /me trả globalRole theo contract 1.4.0 — đang được worker khác thêm); push (server/src/push gửi payload chung "Có tin nhắn mới", PUT/DELETE push-token, app đăng ký Expo push token trong src/services/notificationService.js — chạy thật cần service account FCM + `eas credentials`); Caddy chỉ TLS 1.2/1.3 + HSTS (infra/Caddyfile); FLAG_SECURE toàn app (usePreventScreenCapture trong src/App.js); hardening manifest + docs/security/manifest-checklist.md; demo b IDOR có --self-test; smoke test stack thật: docs/plan/p2-stack-smoke.md, scripts/smoke-auth.mjs.

## Việc
1. Mỗi file: thêm mục "Đợt 2 — đã làm giúp thêm (29/11/2026)" (bảng: việc, cơ chế/demo, file chính, lệnh test/demo) + giải thích ngắn cơ chế mới và cách demo (H3, H4, H5, H6, H7 phần allowBackup cho Hải; Q2, Q3, Q4, Q6, Q8, Q9 cho Quân).
2. Sửa mục "CÒN LẠI" cho đúng: gạch/bỏ những việc nay đã xong; giữ lại việc thật sự còn: Hải — duyệt thiết bị mới bằng thiết bị cũ, chứng minh Keystore + demo g, hồ sơ/avatar/đổi mật khẩu/xóa tài khoản, audit log UI cho người dùng, kiểm tra trên thiết bị thật; Quân — cấu hình FCM thật (service account + eas credentials), root/emulator detection (Q10), demo f MITM chạy với APK release (Q7), build release R8 + ký + soi merged manifest (Q11), kiểm tra trên thiết bị thật.
3. Mục "Lưu ý": phần chưa chạy trên thiết bị thật.
Không nhắc AI/Claude/agent ở bất kỳ đâu.

## ĐƯỢC sửa
docs/handover/L1-Hai.md, docs/handover/L3-Quan.md.

## Luật chung
- Không chạy lệnh dài; KHÔNG kết thúc lượt khi lệnh còn chạy nền; chỉ kết thúc bằng worker_done.
- KHÔNG git commit/push/branch/checkout/stash.
