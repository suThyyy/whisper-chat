# l2-server-messages — server messages/events/socket skeleton (claude)
Mục tiêu: gateway Fastify module của Lát 2 theo 02-final-plan.md mục 4 (bảng messages, message_recipients, device_message_dedup, inbox_events/outbox_jobs), mục 6 (POST/GET /chats/:id/messages, GET /sync, socket inbox.changed, event.ack) và contracts/ (đóng băng) + server/prisma/schema.prisma.
Việc: (1) server/src/messages/: POST gửi tin — kiểm schema envelope, idempotency (cùng messageId+envelopeHash → 200 không nhân đôi; khác hash → 409; counter đã dùng cho ID khác → 409), lưu envelope ciphertext (KHÔNG BAO GIỜ plaintext), ghi message+recipients+seq+inbox event trong 1 transaction; GET lịch sử phân trang (cursor seq,messageId; limit≤50) và GET một tin: kiểm membership + audience thiết bị + recall + expiry theo đồng hồ server. (2) server/src/events/: inbox events + outbox worker. (3) server/src/socket/: handshake auth {accessToken,protocolVersion:1}, inbox.changed (chỉ ID), /sync. (4) server/src/crypto-verification/: verify Ed25519 thật trên "whisperchat/envelope/v1"+0x00+JCS(envelope không signature), kiểm exact recipient set/roster hash/counter; dùng @noble đã cài; dùng vectors tests/security/vectors.json (xem src/security/API.md; server chạy TS/Node nên viết bản server riêng, không import từ src/ của app). (5) 1 dòng register trong server/src/app.ts.
Phụ thuộc/stub: JWT middleware + device keys (Hải), friends/chats/groups membership (Quân) — chưa có thì dùng interface + fixture/seed theo contract, KHÔNG viết thay phần của họ. Files/jobs/recall/expiry là task sau, KHÔNG làm ở đây.
ĐƯỢC sửa: server/src/{messages,events,socket,crypto-verification}/, tests/server/message*, server/src/app.ts (1 dòng). KHÔNG sửa server/package.json, prisma schema (ask nếu cần), contracts/. Không chạy `npm ci`, không đụng node_modules ngoài repo này.
Xong khi: `cd server && npm test && npm run lint && npm run build` exit 0; test: gửi trùng, khác hash, counter reuse, non-member 404, sai chữ ký, sửa envelope → reject; DB chỉ chứa ciphertext.
CẤM (áp dụng mọi task Lát 2):
- KHÔNG git commit/push/branch (LEAD commit sau review).
- KHÔNG xóa dữ liệu ngoài repo (cache, Recycle Bin, Docker prune...). Thiếu dung lượng (ổ D rất ít chỗ) thì `ask`.
- KHÔNG chạy server phụ trên cổng 8443 (gateway thật dùng).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author trong code, commit, docs.
- Không log plaintext/khóa/token; không fallback plaintext khi giải mã lỗi.
- Không sửa vùng của Hải (auth, sessions, devices, users, rate-limit, audit, platform/security, screens Login/SignUp/Profile/Account/Devices/LockScreen) và Quân (friends, groups, chats, policy, presence, push, admin, plugins/, Caddyfile, screens Users/Friends/Group*/ChatInfo/Admin/Settings). contracts/ đã đóng băng: muốn đổi thì `ask`.
- Báo lỗi trung thực: phần nào đã chạy test thật, phần nào suy luận. Nêu rõ lệnh + exit code.
- Đọc docs/plan/02-final-plan.md (mục 4, 5, 6) và contracts/ trước khi làm.
