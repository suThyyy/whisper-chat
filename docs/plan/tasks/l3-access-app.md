# l3-access-app — Lát 3 (Quân) ưu tiên 1, phần APP (Haiku)

Bối cảnh: Quân chưa làm gì; owner (suThyy) làm hộ phần ưu tiên 1. Repo: D:\ForIntern\WhisperChat-Ctere1. Cùng thư mục còn 3 worker khác (Lát 1 server, Lát 1 app, Lát 3 server). Bạn chỉ làm app Lát 3, bám contract.

Đọc: contracts/openapi.yaml v1.2.0 (GET /users, /friends, /friend-requests (+accept/reject), /blocks, /chats/direct, GET /chats, /groups, /groups/{id}/invites, /group-invites/{id}/accept|reject, /groups/{id}/members/{uid}, /groups/{id}/leave, role); src/api/messagesApi.js (cách tạo httpClient/base URL và xử lý lỗi — làm giống hệt); src/services/l2Session.js (lấy access token); src/services/l2Chats.js (adapter chat đã có — dùng lại, không sửa); các screen hiện tại src/screens/Users.js, Group.js, ChatInfo.js (đang dùng Firebase).

## Việc (theo thứ tự)
1. `src/api/friendsApi.js`, `src/api/groupsApi.js`: gọi đúng các route trên, dùng httpClient giống messagesApi (Bearer token từ l2Session), không log token.
2. `src/screens/Users.js`: tìm người dùng (≥3 ký tự), gửi lời mời kết bạn, tạo chat 1-1 qua POST /chats/direct rồi điều hướng sang màn Chat như hiện tại. Bỏ Firebase khỏi màn này.
3. `src/screens/Friends.js` (mới): danh sách bạn, lời mời đến (chấp nhận/từ chối), chặn/bỏ chặn.
4. `src/screens/Group.js`: tạo nhóm, chọn bạn để mời. `src/screens/ChatInfo.js`: danh sách thành viên + vai trò; nút kick/đổi vai trò chỉ hiện khi đủ quyền (server vẫn là nơi kiểm quyền); rời nhóm.
5. Test `tests/client/friends-*.test.js` (jest, mock fetch/httpClient): API gọi đúng route + method + body; Users tạo direct chat; lỗi 403/404 hiển thị thông báo chung.

## ĐƯỢC sửa
src/api/friendsApi.js, src/api/groupsApi.js, src/screens/Users.js, src/screens/Friends.js, src/screens/Group.js, src/screens/ChatInfo.js, tests/client/friends-*.
KHÔNG sửa: src/App.js (ghi trong báo cáo route cần thêm cho màn Friends), server/, src/security/, src/services/, src/realtime/, các screen khác, contracts/.

## Xong khi
`npx jest --runInBand tests/client/friends` exit 0; `npx eslint src/api/friendsApi.js src/api/groupsApi.js src/screens/Users.js src/screens/Friends.js src/screens/Group.js src/screens/ChatInfo.js` 0 lỗi; báo cáo ghi route cần thêm vào App.js.

## Luật chung
- Phải nhanh: mục tiêu ≤2 giờ.
- node_modules gốc có thể đang được cài lại: chưa có `node_modules/.bin/jest` thì viết code trước, chạy test sau. KHÔNG `npm ci`/`npm install`, KHÔNG thêm dependency.
- CHỈ sửa file trong danh sách ĐƯỢC sửa. Lỗi ở file của worker khác → không sửa, ghi vào báo cáo.
- KHÔNG git commit/push/branch/checkout/stash. contracts/: KHÔNG sửa.
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author ở bất kỳ đâu.
- Không log token; lỗi hiển thị thông báo chung. Comment ít.
- Báo cáo trung thực: lệnh + exit code; phần nào test thật, phần nào chưa chạy.
