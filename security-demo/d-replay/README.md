# d) Replay / retry idempotency (B5)

| | |
|---|---|
| Task | T-13, T-15, T-21 (B5) |
| MASVS group | MASVS-CRYPTO, MASVS-NETWORK |
| Destructive | Không — cần `--demo-only` khi chạy gateway thật (chế độ `--self-test` chạy in-process, không chạm DB) |
| Endpoint (contract v1.2.0) | `POST /chats/{chatId}/messages`, `GET /sync` |
| Trạng thái | `--self-test` hoàn chỉnh (chạy gateway thật in-process + `src/security`); `--demo-only` đã chuẩn bị guard & probe HTTPS, chờ tích hợp auth thật. |

## Giải thích nhanh cho người demo (B5)

- Mục tiêu chứng minh cơ chế **S10 (Message Integrity)** kết hợp chống **replay attack** và **retry an toàn khi rớt mạng**:
  1. **Retry hợp lệ (mất ACK mạng):** Client gửi lại đúng phong bì đã ký (cùng `messageId`, `Idempotency-Key` và `envelopeHash`) → server trả `200` với `idempotent: true` và nguyên kết quả cũ, **không** tạo thêm bản ghi tin nhắn, **không** nhân đôi sự kiện `/sync` hay job push.
  2. **Chống ghi đè cùng `messageId`:** Gửi phong bì khác nội dung nhưng trùng `messageId` → server từ chối `409 IDEMPOTENCY_CONFLICT`.
  3. **Chống replay theo bộ đếm thiết bị (`senderCounter`):** Mỗi thiết bị có `high-water mark` tăng đơn điệu; dùng lại counter cũ hoặc gửi counter thấp hơn cho `messageId` mới → `409 COUNTER_REUSED`.
  4. **Chống chỉnh sửa header / replay sang chat khác:** Đổi `messageId`, `senderCounter`, hoặc `chatId` sau khi ký → bị chặn ngay bởi kiểm tra chữ ký Ed25519 (`400 E2EE_VERIFICATION_FAILED`) hoặc ràng buộc đường dẫn (`400 CHAT_MISMATCH`).

## Prerequisites

- **Chế độ `--self-test`:** chỉ cần Node ≥ 20 (đã cài `server/node_modules/tsx`), **không** cần Docker hay PostgreSQL. Dùng khóa TEST-ONLY từ `tests/security/vectors.json`.
- **Chế độ `--demo-only` (sau tích hợp auth):**
  - Gateway HTTPS trong allowlist (`whisperchat.lan`, `localhost`, `127.0.0.1`).
  - `WC_DEMO_ACCESS_TOKEN` (JWT access token thật của Alice) và file phong bì đã ký `--envelope-file=<path>` (capture từ client test build, không chứa private key).

## Các bước

1. Gửi tin E2EE hợp lệ `E` (counter `3001`) → `201 Created`, `seq: "1"`, đúng 1 sự kiện `/sync` cho Bob.
2. Gửi lại `E` y nguyên (cùng `messageId` + `envelopeHash`) → `200 OK` với `idempotent: true`, vẫn chỉ 1 message, 1 sự kiện `/sync`, 1 push job.
3. Gửi phong bì mới (ký hợp lệ) nhưng trùng `messageId` với nội dung khác → `409 IDEMPOTENCY_CONFLICT`.
4. Gửi phong bì mới (ký hợp lệ) nhưng dùng lại counter `3001` hoặc counter thấp hơn `3000` → `409 COUNTER_REUSED`.
5. Sửa `header.messageId` hoặc `header.senderCounter` sau khi ký → `400 E2EE_VERIFICATION_FAILED`.
6. Gửi lại `E` sang `chatId` khác (cả nguyên bản lẫn sửa `header.chatId` không ký lại) → `400 CHAT_MISMATCH` / `400 E2EE_VERIFICATION_FAILED`.
7. Gửi tin hợp lệ kế tiếp (counter `3002`, `messageId` mới) → `201 Created`, `seq: "2"` (xác nhận phiên vẫn hoạt động bình thường).

## Chạy

### 1. Chế độ `--self-test` (in-process, chạy ngay được)

```sh
node security-demo/d-replay/run.js --self-test
# Hoặc chạy trực tiếp bằng tsx:
node server/node_modules/tsx/dist/cli.mjs security-demo/d-replay/self-test.mjs
```

### 2. Chế độ `--demo-only` (gateway thật qua guard)

```sh
# Dry-run: chỉ kiểm tra guard và in kế hoạch
node security-demo/d-replay/run.js \
  --demo-only --base-url=https://whisperchat.lan:8443/v1 --dry-run

# Chạy live (cần tích hợp auth thật + captured envelope)
WC_DEMO_ACCESS_TOKEN=<jwt> node security-demo/d-replay/run.js \
  --demo-only --base-url=https://whisperchat.lan:8443/v1 \
  --envelope-file=path/to/captured-envelope.json
```

Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa hiện thực (chế độ live chờ tích hợp).

## Expected result

- Ở `--self-test`: toàn bộ 9 assertion in `[PASS]`, JSON tổng kết `"pass":true,"passed":9,"total":9`, exit code `0`.
- Exact retry trả `200` với `idempotent: true`, số lượng message / `/sync` event / outbox job không tăng.
- Mọi biến thể conflict / counter replay / header tamper / cross-chat replay đều trả `409` hoặc `400` và không ghi thêm bản ghi.

## Machine assertions

- [x] exact retry = `200` cùng receipt (`idempotent: true`) (`--self-test`)
- [x] Bob `/sync` chỉ có đúng 1 event và lịch sử chỉ có 1 message cho `messageId` (`--self-test`)
- [x] không tạo thêm push outbox job khi retry (`--self-test`)
- [x] cùng `messageId` khác `envelopeHash` = `409 IDEMPOTENCY_CONFLICT` (`--self-test`)
- [x] counter đã dùng hoặc thấp hơn high-water mark cho `messageId` khác = `409 COUNTER_REUSED` (`--self-test`)
- [x] sửa header sau khi ký (`messageId`, `senderCounter`, `chatId`) hoặc gửi sai chat = `400` (`--self-test`)

## Reset / cleanup

- Chế độ `--self-test` dùng `InMemoryMessageStore`, tự dọn khi tiến trình kết thúc.
- Chế độ `--demo-only`: xem `security-demo/README.md` mục Reset. Report chỉ ghi `requestId` và kết quả đã redact; không ghi password/token/key/plaintext.
