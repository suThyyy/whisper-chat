# l3-access-server — Lát 3 (Quân) ưu tiên 1, phần SERVER (Sonnet)

Bối cảnh: Quân chưa làm gì; owner (suThyy) làm hộ phần ưu tiên 1. Repo: D:\ForIntern\WhisperChat-Ctere1 (đang ở nhánh feat/l1-auth; LEAD sẽ tách commit sang nhánh feat/l3-access). Cùng thư mục còn 3 worker khác: Lát 1 server (server/src/{auth,sessions,devices,users,rate-limit,audit}, server/src/app.ts), Lát 1 app (src/api/auth*, src/platform/security, src/contexts/Auth*, Login/SignUp, src/App.js), Lát 3 app (src/api/{friends,groups}*, screens Users/Friends/Group/ChatInfo). Bạn chỉ làm server Lát 3.

Đọc: docs/plan/02-final-plan.md mục 3 (Ma trận phân quyền), mục 4 (friendships, blocks, chats, memberships, group_invites, rosterRevision, lock order), mục 6 (endpoint users/friends/blocks/chats/groups/roster); docs/plan/04-team-split-and-demo.md mục 4.3 (Q1, Q4, Q5) và 7.3; contracts/openapi.yaml v1.2.0 (Roster.rosterRevision = e2ee-envelope.schema.json#/$defs/rosterRevision, xem contracts/CHANGELOG.md 1.2.0); server/prisma/schema.prisma; server/src/messages/ports.ts (AccessTokenVerifier, ChatDirectory, CurrentRoster, RosterResponse); server/src/crypto-verification (computeRosterHash — roster route PHẢI dùng đúng hàm này, cùng snapshot với devices + rosterRevision); server/src/messages/index.ts và server/src/files/index.ts (cách Lát 2 nhận deps và đăng ký route).

## Thứ tự làm (cắt từ dưới lên nếu thiếu giờ)
1. `server/src/friends/`, `server/src/chats/`, `server/src/groups/`, `server/src/policy/`:
   - GET /users?query= (≥3 ký tự, ≤20 kết quả, prefix tên, KHÔNG trả email); POST /friend-requests, accept/reject (chỉ người nhận), DELETE /friends/:uid, PUT/DELETE /blocks/:uid (bị chặn → không gửi lời mời, không tạo chat).
   - POST /chats/direct (chỉ khi đã là bạn accepted; cặp duy nhất), GET /chats (chat mình là thành viên active).
   - POST /groups (người tạo là owner, ≤10 thành viên), PATCH /groups/:id (rename: owner/admin), POST /groups/:id/invites (owner/admin mời bạn accepted của mình) + accept/reject, DELETE /groups/:id/members/:uid (owner kick được mọi người trừ mình; admin chỉ kick member thường), POST /groups/:id/leave (owner phải transfer trước), PATCH .../role (owner only). Transfer-owner/dissolve chỉ khi còn giờ.
   - Mọi thay đổi membership/role tăng membershipRevision trong transaction, theo lock order mục 4.
   - GET /chats/:id/roster: chỉ thành viên active; devices approved của mọi thành viên active + rosterRevision {membershipVersion, deviceVersions} + rosterHash từ cùng snapshot. Hiện thực ChatDirectory (isActiveMember, getRoster) bằng Prisma.
   - `policy/`: helper kiểm quyền dùng chung; ID lạ hoặc không phải thành viên → 404; hành động bị cấm trên đối tượng đã đọc hợp lệ → 403.
   - Auth: nhận AccessTokenVerifier qua deps (như Lát 2). KHÔNG sửa server/src/app.ts: export `registerAccessSlice(app, deps)` + factory ChatDirectory, ghi trong báo cáo đúng các dòng LEAD cần thêm vào app.ts.
2. Test `server/test/{friends,group,policy,chats}-*.test.ts` (vitest + inject + fixture verifier): tìm kiếm không lộ email; chưa là bạn → không tạo direct; bị chặn → không mời; member kick/rename → 403; admin kick member OK, kick owner → 403; IDOR: user C đọc roster/chat của A–B → 404; rosterHash khớp computeRosterHash và rosterRevision tăng sau kick. Postgres thật `server/test/access-store.pg.test.ts` (skip khi không có TEST_DATABASE_URL): container `wc-l3-pgtest` cổng 55434: `docker run -d --rm --name wc-l3-pgtest -e POSTGRES_USER=wctest -e POSTGRES_PASSWORD=wctest-local-only -e POSTGRES_DB=whisperchat_test -p 127.0.0.1:55434:5432 --tmpfs /var/lib/postgresql/data:rw postgres:16-bookworm`, `npx prisma migrate deploy`.

## ĐƯỢC sửa
server/src/{friends,chats,groups,policy}/, server/test/{friends,group,policy,chats}-*.test.ts, server/test/access-store.pg.test.ts.
KHÔNG sửa: server/src/app.ts, mọi thứ Lát 1 và Lát 2, src/, contracts/, prisma schema.

## Xong khi
`cd server && npx vitest run test/friends test/group test/policy test/chats` exit 0; `cd server && npx tsc -p tsconfig.json --noEmit` exit 0 (nếu lỗi nằm ở file worker khác thì ghi rõ); test pg chạy thật exit 0 (ghi số test); báo cáo ghi chính xác dòng cần thêm vào app.ts.

## Luật chung
- Phải nhanh: mục tiêu ≤2,5 giờ. Thiếu giờ thì cắt từ dưới lên, báo rõ.
- CHỈ sửa file trong danh sách ĐƯỢC sửa. Lỗi ở file của worker khác → không sửa, ghi vào báo cáo.
- KHÔNG `npm ci`/`npm install`, KHÔNG thêm dependency (cần → ask). KHÔNG docker prune, không đụng container không phải của mình; dừng container của mình khi xong.
- KHÔNG git commit/push/branch/checkout/stash. KHÔNG chạy server trên cổng 8443. contracts/ và prisma schema: KHÔNG sửa (thiếu → ask).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author ở bất kỳ đâu.
- Không log token/khóa; lỗi trả thông báo chung. Comment ít.
- Báo cáo trung thực: lệnh + exit code; phần nào test thật, phần nào chưa chạy.
