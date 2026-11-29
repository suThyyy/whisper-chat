# l3-followup — Lát 3 (Quân): nối 4 route danh sách vào app + chặn gửi khi bị block (antigravity)

Bối cảnh: server Lát 3 đã xong, contract đã lên v1.3.0 (đọc contracts/CHANGELOG.md mục 1.3.0 và các path /friend-requests, /blocks, /group-invites, /groups/{...}/members trong contracts/openapi.yaml để biết đúng shape). App Lát 3 (src/api/friendsApi.js, groupsApi.js, src/screens/Friends.js, Group.js, ChatInfo.js, Users.js) đang chạy ở chế độ thiếu dữ liệu vì trước đó chưa có các route này. Repo: D:\ForIntern\WhisperChat-Ctere1. Cùng thư mục còn 1 worker làm server Lát 1 (server/src/{auth,sessions,devices,users,rate-limit,audit}, server/src/app.ts) — không đụng file của họ.

## Việc
1. App: thêm hàm gọi 4 route vào src/api/friendsApi.js / groupsApi.js; nối vào màn:
   - Friends.js: danh sách lời mời kết bạn đến (chấp nhận/từ chối) và đi, danh sách người đã chặn (bỏ chặn).
   - ChatInfo.js: thành viên + vai trò từ GET members; nút kick/đổi vai trò/rời nhóm dựa theo myRole (server vẫn là nơi kiểm quyền).
   - Group.js hoặc Friends.js: danh sách lời mời vào nhóm đến (chấp nhận/từ chối).
   Bỏ các chỗ "degrade"/TODO cũ liên quan.
2. Server (chỉ trong server/src/chats/ hoặc server/src/policy/): chặn gửi tin trong chat 1-1 khi một trong hai bên đã block bên kia (kịch bản demo Q1: "bị chặn thì không gửi được"). Cách làm: trong hiện thực ChatDirectory.isActiveMember của Lát 3, với chat direct, trả false nếu có Block giữa hai người (route gửi tin của Lát 2 sẽ trả 404). Thêm test vitest cho trường hợp này (server/test/chats-*.test.ts).
3. server/package.json: thêm `test/access-store.pg.test.ts` vào script `test:pg` (chỉ sửa dòng script đó).
4. Test app: cập nhật/bổ sung tests/client/friends-*.test.js cho 4 route mới.

## ĐƯỢC sửa
src/api/friendsApi.js, src/api/groupsApi.js, src/screens/{Friends,Group,ChatInfo,Users}.js, tests/client/friends-*, server/src/chats/, server/src/policy/, server/test/chats-*.test.ts, server/package.json (chỉ script test:pg).
KHÔNG sửa: contracts/, server/src/app.ts, mọi file Lát 1/Lát 2, src/App.js.

## Xong khi
`npx jest --runInBand tests/client/friends` exit 0; `cd server && npx vitest run test/chats test/friends test/group test/policy` exit 0; `cd server && npx tsc -p tsconfig.json --noEmit` exit 0 (lỗi ở file Lát 1 đang làm dở thì ghi rõ, không sửa); eslint các file app đã sửa 0 lỗi.

## Luật chung
- Chạy lệnh ở foreground, mỗi lệnh timeout ≤5 phút; KHÔNG kết thúc lượt khi lệnh còn chạy nền. Treo >15 phút thì dừng và báo.
- KHÔNG npm ci/npm install, KHÔNG thêm dependency. KHÔNG git commit/push/branch/checkout/stash.
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author ở bất kỳ đâu. Comment ít. Không log token.
- Báo cáo trung thực: lệnh + exit code; phần nào chưa chạy.
