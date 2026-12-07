# p3-server: hoàn thiện server Lát 1 (hồ sơ, tài khoản, duyệt thiết bị)
Đọc: contracts/openapi.yaml (/me*, /devices*), docs/plan/02-final-plan.md mục 3-4 (enrollment, account delete, lock order), server/src/{auth,devices,users,sessions,files}/, docs/handover/L1-Hai.md mục CÒN LẠI.
## Việc
1. PATCH /me; POST /me/password (recent reauth + currentPassword; thu hồi mọi phiên KHÁC và ngắt socket); POST /me/delete (reauth; owner nhóm phải transfer/dissolve trước thì 409; thu hồi mọi phiên/thiết bị, vô danh hóa hồ sơ, email cũ đăng ký lại không nhận UID/lịch sử cũ; tăng roster version).
2. Duyệt thiết bị: POST /devices/enroll và POST /devices/{id}/approve. Chữ ký LEAD chốt: approvalSignature = Ed25519(khóa thiết bị duyệt, UTF8("whisperchat/device-approval/v1") || 0x00 || UTF8(JCS({userId, approvingDeviceId, deviceId, keyVersion, x25519Public, ed25519Public}))). Server verify thật; approvingDeviceId phải đúng device của access token và APPROVED; tối đa 3 thiết bị (khóa dòng User); tăng deviceRosterVersion; ghi audit. Sau duyệt thiết bị mới đăng nhập lại được; trước duyệt không có quyền chat.
   Thiết bị duyệt cần khóa công khai của máy chờ: GET /devices trả thêm trường tùy chọn `bundle` (DeviceBundle) cho thiết bị của chính mình.
3. Avatar: PUT /me/avatar (image/jpeg hoặc image/png, tối đa 512 KiB, kiểm magic bytes, body nhị phân), DELETE /me/avatar, GET /users/{userId}/avatar (chỉ chính mình, bạn accepted hoặc chung chat; còn lại 404; nosniff, Cache-Control private). Lưu trong volume với tên ngẫu nhiên, migration MỚI chỉ thêm cột. Ghi rõ avatar KHÔNG E2EE.
4. Contract 1.5.0 (chỉ thêm, owner đã duyệt): `bundle`, 3 route avatar, CHANGELOG ngày 2026-12-07, fixtures. Vector server/test/fixtures/device-approval.vector.json (khóa test, input, signingBytesHex, signature); LÀM VECTOR VÀ CONTRACT ĐẦU TIÊN vì worker app cần.
5. Audit: POST /security-events cho app báo môi trường không an toàn (enum rooted|emulator, 5/giờ/thiết bị), ghi AuditEvent.
6. Test server/test/p3-*.test.ts cho từng mục gồm ca tấn công (sai chữ ký, tráo khóa, thiết bị thứ 4, duyệt bằng thiết bị đã thu hồi, người lạ lấy avatar), và chạy Postgres thật cổng 55441 cho toàn bộ *.pg.test.ts kể cả p3.
## ĐƯỢC sửa
server/src/**, server/test/**, server/package.json (chỉ script test:pg), server/prisma/schema.prisma + migration mới, contracts/**, tests/contracts/**.
## Xong khi
cd server && npm test && npm run lint && npm run build exit 0; mọi pg test exit 0; npx jest --runInBand tests/contracts exit 0.

## Luật chung
- Repo D:\ForIntern\WhisperChat-Ctere1, nhánh feat/final-p3, DÙNG CHUNG với 3 worker khác (p3-server, p3-app-account, p3-app-chat, p3-demos). CHỈ sửa file trong ĐƯỢC sửa; lỗi ở file người khác thì ghi vào báo cáo. Thiếu gì thì ask.
- Lệnh chạy FOREGROUND, có timeout; KHÔNG kết thúc lượt khi lệnh còn chạy nền. Chỉ kết thúc bằng worker_done (kèm lệnh + exit code) hoặc ask.
- KHÔNG npm ci/install, không thêm dependency (expo-camera, expo-device, qrcode-generator đã cài). KHÔNG git commit/push/branch/checkout/stash/reset/clean. KHÔNG docker prune, compose down -v, xóa image/volume.
- Container Postgres test: tên riêng wc-<task>, --rm --tmpfs, cổng riêng, dừng khi xong. Không đụng dữ liệu DB demo trừ khi spec nói rõ.
- KHÔNG ghi Claude/AI/agent là tác giả hay co-author. Không log/in mật khẩu, khóa, token, plaintext. Lỗi xác thực trả thông báo chung, fail-closed. Comment ít.
- Không làm yếu hay xóa test/kiểm tra bảo mật để cho xanh. Báo trung thực phần test thật, phần chưa chạy, phần cắt.
