# handover-l3 — viết docs/handover/L3-Quan.md (antigravity)

Mục tiêu: file bàn giao tiếng Việt cho Quân (Lát 3) đọc để HIỂU phần đã được làm giúp và tự trả lời giảng viên. Chỉ viết tài liệu, KHÔNG sửa code.

Nguồn để đọc (đọc code thật, không đoán):
- docs/plan/04-team-split-and-demo.md (mục 1, 2, 4.3 Q1–Q11, 7.3, 7.4), docs/plan/02-final-plan.md mục 3 (Ma trận phân quyền), mục 4 (friendships, blocks, chats, memberships, group_invites, rosterRevision, lock order), mục 6.
- contracts/CHANGELOG.md (1.2.0 rosterRevision, 1.3.0 bốn route danh sách).
- Server: server/src/friends/, server/src/chats/ (index.ts, store.ts, prisma-store.ts — ChatDirectory, roster, chặn block trong chat 1-1), server/src/groups/, server/src/policy/, server/test/{friends,group,policy,chats}-*.ts, server/test/access-store.pg.test.ts.
- App: src/api/friendsApi.js, src/api/groupsApi.js, src/screens/Users.js, Friends.js, Group.js, ChatInfo.js, Settings.js, tests/client/friends-*.

## Nội dung bắt buộc của docs/handover/L3-Quan.md
1. Tiêu đề, rồi dòng: "Người làm giúp: suThyy — ngày 29/11/2026". Không nhắc AI/Claude/agent ở bất kỳ đâu.
2. Bảng "Đã làm giúp" (ưu tiên 1): task gốc (T-10 phần friends, T-15 phần quyền), cơ chế (S8 RBAC & Access Control, F2 tìm kiếm/kết bạn, chat 1-1/nhóm với vai trò), file chính, lệnh test.
3. Giải thích dễ hiểu: ma trận quyền owner/admin/member (bảng), vì sao kiểm quyền ở server chứ không chỉ ẩn nút; IDOR là gì và vì sao trả 404 cho ID lạ; membershipRevision/rosterRevision/rosterHash và quan hệ với E2EE của Lát 2 (kick → roster đổi → tin mới không bọc khóa cho người bị kick); chặn (block): không mời được, không tạo chat được, và trong chat 1-1 đã có thì không gửi/đọc qua server được nữa (ghi rõ hành vi: cả hai phía mất quyền truy cập chat trên server khi có block); bốn route danh sách mới ở contract 1.3.0.
4. Cách chạy: lệnh test server (vitest các file trên, test:pg với container Postgres tạm — lệnh docker mẫu trong docs/plan/tasks/l3-access-server.md), jest tests/client/friends.
5. Cách demo Q1 và Q5 (thao tác cụ thể trên app), Q4 IDOR bằng curl thủ công (script demo b là việc còn lại).
6. Câu hỏi giảng viên có thể hỏi + trả lời (04 mục 7.3, mở rộng theo code).
7. "CÒN LẠI — Quân phải làm" (đủ, có gợi ý file/hướng làm): presence (F6, Q2); push FCM (F6, Q3) với các bước: Firebase project whisperchat-aef27 đã có app Android com.whisperchat.app; file google-services.json để ở gốc repo (gitignored, xin owner); thêm `android.googleServicesFile: './google-services.json'` vào app.config.js; tạo service account key ở Project settings → Service accounts (BÍ MẬT, không commit); tải lên Expo bằng `eas credentials` (FCM V1); gateway gửi qua expo-server-sdk payload chung "Có tin nhắn mới"; lưu token qua PUT /devices/:id/push-token. Tiếp theo: Caddy TLS 1.2/1.3 + HSTS (S3, Q8); demo f MITM (Q7); script demo b IDOR (Q4); màn Admin + khóa user (Q6); FLAG_SECURE + che Recent Apps (Q9); root/emulator (Q10); hardening manifest + checklist + release R8/ký (Q11); áp rate limit cho các route Lát 3 (dùng server/src/rate-limit của Lát 1); transfer-owner/dissolve nhóm nếu chưa có.
8. Mục "Lưu ý": phần nào chưa chạy trên thiết bị thật.

## ĐƯỢC sửa
Chỉ tạo docs/handover/L3-Quan.md.

## Luật chung
- Không chạy lệnh dài; nếu chạy thì foreground, timeout ≤5 phút; KHÔNG kết thúc lượt khi lệnh còn chạy nền.
- KHÔNG git commit/push/branch/checkout/stash. KHÔNG sửa code.
- Xong thì gửi worker_done kèm số dòng của file và danh sách mục.
