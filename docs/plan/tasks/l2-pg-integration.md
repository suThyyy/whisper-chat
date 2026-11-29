# l2-pg-integration — test tích hợp PrismaMessageStore với Postgres thật (claude, worker cũ ctx_75b8d0dc1693)
Mục tiêu: chứng minh PrismaMessageStore (raw SQL tham số hóa, FOR UPDATE) chạy đúng trên PostgreSQL 16 thật.
Môi trường (đã kiểm): repo KHÔNG có docker-compose file; Docker daemon hiện KHÔNG chạy. Thứ tự thử: (a) Postgres 16 đã cài sẵn trên máy (psql/pg_ctl trong PATH hoặc Program Files); (b) khởi động Docker Desktop rồi `docker run` postgres:16 tạm, cổng 55432, KHÔNG volume bền (dùng --rm, tmpfs nếu được). Nếu cả hai không được hoặc ổ đĩa không đủ chỗ → `ask`, KHÔNG tự cài phần mềm, KHÔNG docker prune/xóa image/volume có sẵn.
Việc: `npx prisma generate` + migrate/`db push` lên DB test riêng (tên whisperchat_test); viết server/test/message-store.pg.test.ts chạy khi có biến môi trường TEST_DATABASE_URL (skip rõ ràng nếu không có, in lý do); phủ: gửi tin + recipients + seq + inbox event trong 1 transaction; idempotent 200 / 409 khác hash / 409 counter reuse; 2 lần gửi song song cùng counter → đúng 1 thành công; seq tăng đơn điệu, không trùng dưới gửi song song (≥20 request đồng thời); history phân trang không thiếu/trùng; non-audience device không đọc được; bảng messages chỉ có envelope ciphertext (assert không chứa plaintext mẫu). Sửa bug store nếu phát hiện.
ĐƯỢC sửa: server/src/messages/ (store/repository), server/test/message-store*.ts, script test trong server nếu cần thêm `test:pg` (chỉ server/package.json scripts, KHÔNG thêm dependency). KHÔNG sửa server/src/files/, server/src/jobs/ (worker khác đang làm), prisma/schema.prisma (cần đổi thì ask), contracts/.
Xong khi: `cd server && npm test && npm run lint && npm run build` exit 0; `TEST_DATABASE_URL=... npm run test:pg` (hoặc lệnh tương đương) exit 0 với output số test; ghi lại cách dựng DB trong báo cáo. Dọn container tạm sau khi xong (chỉ container mình tạo).
CẤM (áp dụng mọi task Lát 2):
- KHÔNG git commit/push/branch (LEAD commit sau review).
- KHÔNG xóa dữ liệu ngoài repo (cache, Recycle Bin, Docker prune...). Thiếu dung lượng (ổ D rất ít chỗ) thì `ask`.
- KHÔNG chạy server phụ trên cổng 8443 (gateway thật dùng).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author trong code, commit, docs.
- Không log plaintext/khóa/token; không fallback plaintext khi giải mã lỗi.
- Không sửa vùng của Hải (auth, sessions, devices, users, rate-limit, audit, platform/security, screens Login/SignUp/Profile/Account/Devices/LockScreen) và Quân (friends, groups, chats, policy, presence, push, admin, plugins/, Caddyfile, screens Users/Friends/Group*/ChatInfo/Admin/Settings). contracts/ đã đóng băng: muốn đổi thì `ask`.
- Báo lỗi trung thực: phần nào đã chạy test thật, phần nào suy luận. Nêu rõ lệnh + exit code.
- Đọc docs/plan/02-final-plan.md (mục 4, 5, 6) và contracts/ trước khi làm.
