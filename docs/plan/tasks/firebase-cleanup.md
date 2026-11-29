# firebase-cleanup — gỡ Firebase còn sót ở app (antigravity)

Bối cảnh: app đã chuyển đăng nhập sang gateway (src/contexts/AuthenticatedUserContext.js, src/platform/security/authSession.js — đọc 2 file này trước để biết hàm logout và đối tượng user). Một số màn còn gọi Firebase auth nên sẽ lỗi khi chạy. Repo: D:\ForIntern\WhisperChat-Ctere1. Cùng thư mục còn worker khác làm server/ và contracts/.

## Việc
1. `src/screens/Account.js`: đăng xuất bằng hàm logout của context (không gọi Firebase signOut). Các chức năng đổi mật khẩu/xóa tài khoản chưa có ở gateway: ẩn nút hoặc hiện thông báo "Chưa hỗ trợ", không gọi Firebase.
2. `src/screens/Profile.js`, `src/screens/Settings.js`: lấy thông tin người dùng (tên, email nếu có) từ context, bỏ import/gọi Firebase. Chức năng chưa có ở gateway (avatar, sửa hồ sơ): ẩn hoặc "Chưa hỗ trợ".
3. `src/contexts/UnreadMessagesContext.js`: bỏ Firebase; giữ nguyên API của context để các màn khác không vỡ, đếm chưa đọc trả 0 nếu chưa có nguồn dữ liệu.
4. `tests/regression/users-screen.test.js`: đang fail 3 test vì Users.js đã được viết lại (không còn Firebase). Cập nhật test cho Users.js mới, giữ ý nghĩa hồi quy (không lỗi TDZ khi render, không tự tạo chat với chính mình) nếu còn áp dụng; phần không còn áp dụng thì xóa test đó và ghi lý do trong báo cáo.
5. Chạy `npx jest --runInBand tests/regression tests/client` và `npx eslint` trên các file đã sửa.

## ĐƯỢC sửa
src/screens/Account.js, src/screens/Profile.js, src/screens/Settings.js, src/contexts/UnreadMessagesContext.js, tests/regression/users-screen.test.js.
KHÔNG sửa: server/, contracts/, src/security/, src/services/, src/realtime/, src/api/, src/platform/, src/contexts/AuthenticatedUserContext.js, các screen khác.

## Xong khi
`npx jest --runInBand tests/regression tests/client` exit 0; eslint các file đã sửa 0 lỗi; `grep` không còn import firebase trong 4 file src đã sửa. Báo cáo: lệnh + exit code, test nào bị xóa/sửa và vì sao.

## Luật chung
- Chạy lệnh ở foreground, mỗi lệnh có timeout ≤5 phút; KHÔNG kết thúc lượt khi lệnh còn chạy nền. Treo >15 phút thì dừng lệnh và báo.
- KHÔNG npm ci/npm install, KHÔNG thêm dependency. KHÔNG git commit/push/branch/checkout/stash.
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author ở bất kỳ đâu. Comment ít.
- Báo cáo trung thực.
