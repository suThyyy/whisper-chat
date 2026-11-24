# l2-deps — PR dependency chung (antigravity)
Mục tiêu: thêm 1 lần toàn bộ dependency theo docs/plan/04-team-split-and-demo.md mục 6, pin version chính xác, đảm bảo test + build xanh.
Việc: (1) server/package.json: argon2, jose, @noble/curves, @noble/hashes (khớp 2.4.0 nếu tương thích), expo-server-sdk, node-cron. (2) root package.json: expo-secure-store, expo-local-authentication, expo-screen-capture, socket.io-client, expo-document-picker, expo-image-manipulator, expo-file-system, expo-clipboard — dùng `npx expo install` để đúng bản Expo 58; thư viện root/emulator detection: BỎ QUA (Quân chọn). (3) Pin version chính xác (không ^ ~). (4) Chạy `npm test`, `npm run lint`, `cd server && npm test && npm run lint`; thử build release x86_64 theo docs/BUILD-ANDROID.md (timeout 25 phút; nếu treo >15 phút không output thì dừng và báo).
ĐƯỢC sửa: package.json, package-lock.json, server/package.json, server/package-lock.json. KHÔNG sửa gì khác.
Xong khi: các lệnh test/lint exit 0 (hoặc nêu rõ lỗi có sẵn trước thay đổi), build release thành công hoặc báo nguyên nhân; liệt kê version đã pin.
CẤM (áp dụng mọi task Lát 2):
- KHÔNG git commit/push/branch (LEAD commit sau review).
- KHÔNG xóa dữ liệu ngoài repo (cache, Recycle Bin, Docker prune...). Thiếu dung lượng (ổ D rất ít chỗ) thì `ask`.
- KHÔNG chạy server phụ trên cổng 8443 (gateway thật dùng).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author trong code, commit, docs.
- Không log plaintext/khóa/token; không fallback plaintext khi giải mã lỗi.
- Không sửa vùng của Hải (auth, sessions, devices, users, rate-limit, audit, platform/security, screens Login/SignUp/Profile/Account/Devices/LockScreen) và Quân (friends, groups, chats, policy, presence, push, admin, plugins/, Caddyfile, screens Users/Friends/Group*/ChatInfo/Admin/Settings). contracts/ đã đóng băng: muốn đổi thì `ask`.
- Báo lỗi trung thực: phần nào đã chạy test thật, phần nào suy luận. Nêu rõ lệnh + exit code.
- Đọc docs/plan/02-final-plan.md (mục 4, 5, 6) và contracts/ trước khi làm.
