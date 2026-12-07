# p3-demos: an toàn DB, demo f g h i, PoC Double Ratchet
Phạm vi: CHỈ tấn công hệ thống lab của nhóm trên máy này, dùng security-demo/lib/guard.js. Đọc: security-demo/README.md + mẫu c-tamper, docs/report/ke-hoach-bao-cao.md mục 2.4, 4, 5, compose.yaml, infra/, docs/plan/02-final-plan.md Amendment A3.
## Việc
1. Role DB tối thiểu: role riêng cho gateway chỉ CONNECT/USAGE + SELECT/INSERT/UPDATE/DELETE trên bảng và sequence (kể cả bảng tương lai), không superuser/CREATE/DROP; migration chạy bằng role owner qua biến riêng. Script idempotent infra/scripts/Initialize-DbRole.ps1 sinh mật khẩu ngẫu nhiên vào server/.env (không in ra), áp được cho volume hiện có mà KHÔNG mất dữ liệu. Chứng minh role gateway bị từ chối DROP TABLE và app vẫn chạy.
2. Demo h (security-demo/h-sqli): payload SQLi vào tìm kiếm, đăng nhập, ID, cursor qua gateway nối Postgres tạm cổng 55444; kèm bản đối chứng cố ý ghép chuỗi CHỈ nằm trong script demo trên DB tạm để thấy khác biệt.
3. Demo i (security-demo/i-db-dump): trên DB tạm, tạo dữ liệu thật qua API rồi dump; assert không có plaintext tin, mật khẩu, refresh token; thử dùng hash refresh token lấy được để đăng nhập thì bị từ chối; liệt kê trung thực metadata bị lộ.
4. Demo g (security-demo/g-at-rest): emulator (PIN 1234, APK D:\ForIntern\apk\whisperchat-emulator-release.apk). Nếu image root được thì quét /data/data/com.whisperchat.app tìm canary plaintext, mật khẩu, token. Nếu image không root được thì KHÔNG tải image mới: hoàn thiện script, ghi rõ cần AVD Google APIs và ask.
5. Demo f (security-demo/f-mitm-pinning): proxy TLS lab bằng Node với CA giả; chứng minh client không pin bị đọc traffic còn APK release từ chối cả REST và WSS. KHÔNG cài phần mềm, không cài CA vào Windows hay điện thoại thật; chỉ dùng emulator. Phần nào chưa chạy được trên APK thì ghi rõ.
6. poc/double-ratchet/: JS thuần + @noble, theo spec Signal, độc lập với app; 5 test của A3 (hai chiều nhiều lượt, sai thứ tự trong MAX_SKIP, forward secrecy, post-compromise, sửa header/tag bị từ chối và không làm hỏng state), README tiếng Việt nói rõ chưa audit, chưa tích hợp.
## ĐƯỢC sửa
security-demo/{f-mitm-pinning,g-at-rest,h-sqli,i-db-dump}/, security-demo/README.md, poc/double-ratchet/, infra/scripts/Initialize-DbRole.ps1, compose.yaml, server/.env.example, server/README.md, server/.env (chỉ qua script, sao lưu trước).
## Xong khi
Mỗi demo có --self-test exit 0 hoặc lý do rõ ràng; test PoC exit 0; docker compose up -d healthy với role mới và dữ liệu cũ còn nguyên (so số dòng User/Message trước và sau).

## Luật chung
- Repo D:\ForIntern\WhisperChat-Ctere1, nhánh feat/final-p3, DÙNG CHUNG với 3 worker khác (p3-server, p3-app-account, p3-app-chat, p3-demos). CHỈ sửa file trong ĐƯỢC sửa; lỗi ở file người khác thì ghi vào báo cáo. Thiếu gì thì ask.
- Lệnh chạy FOREGROUND, có timeout; KHÔNG kết thúc lượt khi lệnh còn chạy nền. Chỉ kết thúc bằng worker_done (kèm lệnh + exit code) hoặc ask.
- KHÔNG npm ci/install, không thêm dependency (expo-camera, expo-device, qrcode-generator đã cài). KHÔNG git commit/push/branch/checkout/stash/reset/clean. KHÔNG docker prune, compose down -v, xóa image/volume.
- Container Postgres test: tên riêng wc-<task>, --rm --tmpfs, cổng riêng, dừng khi xong. Không đụng dữ liệu DB demo trừ khi spec nói rõ.
- KHÔNG ghi Claude/AI/agent là tác giả hay co-author. Không log/in mật khẩu, khóa, token, plaintext. Lỗi xác thực trả thông báo chung, fail-closed. Comment ít.
- Không làm yếu hay xóa test/kiểm tra bảo mật để cho xanh. Báo trung thực phần test thật, phần chưa chạy, phần cắt.
