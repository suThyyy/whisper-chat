# l2-demo-docs — demo c (tamper), d (replay) + docs/report/limitations.md (antigravity)

Đọc: security-demo/README.md, security-demo/c-tamper/README.md, security-demo/d-replay/README.md, security-demo/lib/guard.js (bắt buộc dùng guard, cờ --demo-only, allowlist host), các script hiện có trong security-demo/c-tamper/run.js và d-replay/run.js, server/test/message-send.test.ts và message-helpers.ts (cách dựng gateway in-process + envelope thật), src/security/API.md, docs/plan/04-team-split-and-demo.md B4, B5 và mục 7.2/7.4, docs/plan/02-final-plan.md Amendment A3.

Giới hạn thời gian: mỗi lệnh chạy có timeout rõ (≤5 phút). Nếu treo >15 phút không có output thì dừng lệnh đó và báo.

## Việc

1. security-demo/c-tamper/run.js: hoàn thiện kịch bản B4. Có 2 chế độ: (a) `--self-test`: dựng gateway in-process như server tests (không cần Docker/DB), gửi một tin hợp lệ, sửa 1 byte ciphertext (và lần lượt: tag, nonce, wrap, signature, header), rồi chứng minh bằng ASSERTION: server từ chối envelope bị sửa trước commit (chữ ký sai) và receiver (decryptMessage) báo lỗi chung, không trả plaintext; in kết quả PASS/FAIL, exit code ≠ 0 nếu FAIL. (b) `--demo-only` chạy với gateway thật qua guard (chỉ chuẩn bị, ghi rõ cần auth thật — sẽ chạy sau khi tích hợp).
2. security-demo/d-replay/run.js: kịch bản B5, cùng 2 chế độ. Assertion: gửi lại y hệt → 200 idempotent và chỉ có 1 tin; cùng messageId khác nội dung → 409; counter đã dùng cho messageId khác → 409; sửa header sau khi ký → bị từ chối.
3. Cập nhật 2 README tương ứng: cách chạy, kết quả mong đợi, giải thích ngắn cho người demo.
4. `docs/report/limitations.md` (tiếng Việt): mục "Giới hạn & hướng phát triển" theo Amendment A3: sơ đồ X3DH + Double Ratchet (mermaid hoặc ASCII), định nghĩa forward secrecy và post-compromise security, vì sao wc-e2ee-v1 (khóa tĩnh) chưa có, nâng cấp sẽ đổi gì (ephemeral key, signed/one-time prekey, chain key, xóa khóa cũ, tin sai thứ tự), vì sao không dùng PQ (PQXDH/PQ3) và MLS ở quy mô ≤10 người × 3 thiết bị; kèm các giới hạn đã biết ở 04 mục 7.4 (metadata, không thu hồi bản đã nhận, mất thiết bị mất lịch sử, …). Trích nguồn: Signal X3DH, Double Ratchet, PQXDH, RFC 9420 (MLS).

## ĐƯỢC sửa

security-demo/c-tamper/, security-demo/d-replay/, docs/report/limitations.md. Nếu cần chạy TypeScript server in-process thì dùng `npx tsx` (đã có trong server devDependencies).

KHÔNG sửa: security-demo/lib/, các demo khác, server/src, src/, package.json.

## Xong khi

`node security-demo/c-tamper/run.js --self-test` và `node security-demo/d-replay/run.js --self-test` (hoặc lệnh tương đương qua tsx, ghi rõ) exit 0 với các assertion PASS; README cập nhật; limitations.md xong.

## Luật chung (đọc kỹ)
- Hôm nay 28/11, code ĐÓNG BĂNG 22:00. Làm theo thứ tự ưu tiên trong spec; thiếu giờ thì cắt mục cuối, báo rõ đã cắt gì. Mục tiêu báo worker_done trước 21:15.
- Worktree DÙNG CHUNG với 1 worker khác (Lát 2) đang làm song song ở thư mục khác. CHỈ sửa file trong danh sách ĐƯỢC sửa. Thấy lỗi lint/test ở file không phải của mình → không sửa, ghi vào báo cáo.
- Chạy test/lint theo phạm vi của mình: `npx jest --runInBand <đường dẫn test của mình>`, `npx eslint <file của mình>`, `cd server && npx vitest run <test của mình>`, `cd server && npx tsc -p tsconfig.json --noEmit`. Chạy `npm test` toàn bộ ở cuối, báo kết quả kể cả lỗi không phải của mình.
- KHÔNG `npm ci`/`npm install`, KHÔNG đụng node_modules, KHÔNG thêm dependency (cần → `ask`). Ổ C: chỉ còn ~8 GB.
- Postgres test: Docker Desktop có thể đang chạy; container riêng của bạn đặt tên và cổng theo spec, `--rm --tmpfs`, dừng khi xong. KHÔNG docker prune, KHÔNG xóa image/volume/container không phải của mình.
- KHÔNG git commit/push/branch/checkout/stash (LEAD lo git). KHÔNG chạy server trên cổng 8443.
- contracts/ (v1.2.0) và server/prisma/schema.prisma: KHÔNG sửa; thiếu gì → `ask`.
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author ở bất kỳ đâu (code, comment, docs).
- Không log plaintext/mật khẩu/khóa/token; không fallback plaintext; lỗi xác thực trả thông báo chung.
- Comment ít, chỉ khi lý do không tự đọc ra từ code.
- Báo cáo trung thực: lệnh đã chạy + exit code; phần nào test thật, phần nào suy luận/chưa chạy.
