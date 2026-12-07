# p4-device: APK ký release, bản QA, người dùng ảo, chạy thử trên Realme e56d016e
Repo D:\ForIntern\WhisperChat-Ctere1, nhánh feat/final-p3. Đọc docs/plan/apk-build-report.md (JDK 17, init-script CMake ngắn cho MAX_PATH), plugins/, infra/scripts/Initialize-DevSecrets.ps1, server/README.md, security-demo/{f-mitm-pinning,g-at-rest}/, scripts/smoke-auth.mjs.
## Việc, theo thứ tự
1. Chứng chỉ: cấp lại CHỈ infra/public/server.crt bằng ca.key và server.key HIỆN CÓ, thêm SAN IP 192.168.137.1, giữ các SAN cũ. TUYỆT ĐỐI KHÔNG chạy Initialize-DevSecrets -Force (sẽ đổi mật khẩu DB và khóa). Sao lưu cert cũ vào infra/secrets. Xác nhận SPKI vẫn khớp infra/public/pins.json, rồi restart proxy.
2. Ký release: tạo keystore D:\secrets\whisperchat-release.jks và D:\secrets\whisperchat-release.properties với mật khẩu ngẫu nhiên mạnh, không in ra, không ghi đè nếu đã có. Plugin mới plugins/withReleaseSigning.js đọc đường dẫn properties từ biến WHISPERCHAT_KEYSTORE_PROPERTIES; có biến mà thiếu file thì lỗi build, không âm thầm về debug key.
3. Quyền: gỡ SYSTEM_ALERT_WINDOW và RECORD_AUDIO (android.blockedPermissions). Thêm plugin expo-camera với mô tả quyền, không xin micro. Cập nhật docs/security/manifest-checklist.md.
4. Bản QA chỉ để dò lỗi: biến EXPO_PUBLIC_QA_CAPTURE=1 tắt usePreventScreenCapture và đặt debuggable để dùng run-as. Mặc định TẮT. Bản QA phải có dải chữ "QA BUILD - KHÔNG DÙNG DEMO" trên mọi màn. Test: không có biến thì chặn chụp vẫn bật và debuggable=false.
5. Database: docker compose --profile migrate run --rm migrate, rồi docker compose up -d --build gateway proxy. Health OK, số dòng User/Message không giảm.
6. Build 3 APK arm64 cùng chữ ký, lưu D:\ForIntern\apk\: whisperchat-usb.apk (EXPO_PUBLIC_GATEWAY_HOST=127.0.0.1), whisperchat-hotspot.apk (192.168.137.1), whisperchat-qa.apk (127.0.0.1 + QA). Kiểm chữ ký bằng apksigner, manifest bằng aapt2. Ghi nhớ: build tuần tự, ổ C còn khoảng 16 GB, dưới 5 GB thì dừng và ask.
7. Người dùng ảo: scripts/virtual-peer.mjs chạy trên laptop, dùng src/security và API thật qua https://127.0.0.1:8443 có kiểm CA: đăng ký, kết bạn, gửi/nhận tin E2EE, ảnh, thu hồi, tự hủy. Trạng thái và khóa lưu trong infra/secrets/virtual-peer/ (gitignored).
8. Điện thoại: owner cho phép gỡ com.whisperchat.app và cài bản QA, adb reverse tcp:8443. Được bấm các nút trong luồng cài của chính APK này và thao tác TRONG app WhisperChat. KHÔNG mở app khác, không đổi cài đặt máy, không đọc dữ liệu khác, không root. Màn hình đòi PIN hoặc vân tay thì ask, owner tự nhập. Không cài CA vào máy.
9. Đi qua TỪNG màn bằng screencap trên bản QA: đăng ký, đăng nhập, khóa sinh trắc, Chats, Users, Friends, Chat, tệp, menu tin nhắn, safety number, nhóm, ChatInfo, Profile, Account, Devices, Settings, Help, About. Xem ảnh, ghi lỗi giao diện (chữ mờ, tràn, bị bàn phím hoặc thanh hệ thống che, nút không bấm được, lẫn tiếng Anh với tiếng Việt, nội dung còn nhắc Firebase), SỬA rồi build lại và chụp lại. Thống nhất giao diện tiếng Việt. Ảnh lưu docs/plan/screens/p4/, chỉ dùng tài khoản thử.
10. Với người dùng ảo, chạy B1, B2, B6, B7, B8, B9, Q1, Q2 và đổi mật khẩu, avatar. Demo g: run-as trên bản QA quét dữ liệu app tìm mật khẩu, token, khóa, tin canary dạng rõ. Demo f: adb reverse trỏ 8443 của điện thoại sang proxy MITM lab, app phải từ chối REST và WSS; xong trả adb reverse về như cũ.
11. Cuối cùng cài whisperchat-usb.apk (install -r) để owner thử push và sinh trắc. Báo cáo docs/plan/p4-device-report.md: bảng kịch bản đạt/lỗi/chưa chạy kèm bằng chứng.
## ĐƯỢC sửa
plugins/, app.config.js, src/ (trừ src/security/), tests/client/, scripts/, security-demo/{f-mitm-pinning,g-at-rest}/, docs/security/, docs/plan/p4-device-report.md, docs/plan/screens/p4/, infra/public/server.crt. Lỗi ở server hoặc src/security thì ask.
## Xong khi
npm test và npm run lint ở gốc exit 0, 3 APK đạt kiểm tra, báo cáo đầy đủ.

## Luật chung
- Repo D:\ForIntern\WhisperChat-Ctere1, nhánh feat/final-p3 (bạn là worker duy nhất). CHỈ sửa file trong ĐƯỢC sửa; lỗi ở file người khác thì ghi vào báo cáo. Thiếu gì thì ask.
- Lệnh chạy FOREGROUND, có timeout; KHÔNG kết thúc lượt khi lệnh còn chạy nền. Chỉ kết thúc bằng worker_done (kèm lệnh + exit code) hoặc ask.
- KHÔNG npm ci/install, không thêm dependency (expo-camera, expo-device, qrcode-generator đã cài). KHÔNG git commit/push/branch/checkout/stash/reset/clean. KHÔNG docker prune, compose down -v, xóa image/volume.
- Container Postgres test: tên riêng wc-<task>, --rm --tmpfs, cổng riêng, dừng khi xong. Không đụng dữ liệu DB demo trừ khi spec nói rõ.
- KHÔNG ghi Claude/AI/agent là tác giả hay co-author. Không log/in mật khẩu, khóa, token, plaintext. Lỗi xác thực trả thông báo chung, fail-closed. Comment ít.
- Không làm yếu hay xóa test/kiểm tra bảo mật để cho xanh. Báo trung thực phần test thật, phần chưa chạy, phần cắt.
