# c) Tamper 1 byte ciphertext/tag/nonce/AAD/wrap/signature (B4)

| | |
|---|---|
| Task | T-12, T-15, T-21 (B4) |
| MASVS group | MASVS-CRYPTO |
| Destructive | Có ở chế độ `--demo-only` — cần `--demo-only --confirm-db=<WC_DEMO_DATABASE_ID>` (chế độ `--self-test` chạy in-process, không chạm DB) |
| Endpoint (contract v1.2.0) | `POST /chats/{chatId}/messages`, `GET /chats/{chatId}/messages/{messageId}`, SQL fixture role demo |
| Trạng thái | `--self-test` hoàn chỉnh (chạy gateway thật in-process + `src/security`); `--demo-only` đã chuẩn bị guard & fetch HTTPS, chờ tích hợp auth thật + SQL demo role. |

## Giải thích nhanh cho người demo (B4)

- Mục tiêu chứng minh cơ chế **S2 (AES-256-GCM)** và **S10 (Message Integrity)**: server không có khóa giải mã, nhưng mọi hành vi sửa đổi 1 byte ở bất kỳ phần nào của phong bì E2EE (`payload.ciphertext`, `payload.tag`, `payload.nonce`, `wraps[i].ciphertext`, `signature`, `header`/AAD) đều bị phát hiện ở cả 2 lớp:
  1. **Trước khi commit (Server):** Gateway kiểm tra chữ ký Ed25519 trên toàn bộ phong bì (`envelopeWithoutSignature`) → trả `400 E2EE_VERIFICATION_FAILED`, không lưu DB.
  2. **Sau khi commit (DB bị sửa trực tiếp):** Client người nhận tải phong bì về và chạy `decryptMessage` → xác thực chữ ký + AES-256-GCM (kể cả khi giả lập ký lại bằng khóa gửi) → luôn ném cùng một lỗi chung `E2EE_VERIFICATION_FAILED` (`"E2EE verification failed"`, UI hiển thị `"Không xác thực được tin nhắn"`), không bao giờ trả plaintext hay dữ liệu rác.
- Khi khôi phục lại phong bì gốc (cùng `envelopeHash`), người nhận giải mã lại bình thường.

## Prerequisites

- **Chế độ `--self-test`:** chỉ cần Node ≥ 20 (đã cài `server/node_modules/tsx`), **không** cần Docker hay PostgreSQL. Dùng khóa TEST-ONLY từ `tests/security/vectors.json`.
- **Chế độ `--demo-only` (sau tích hợp auth/DB):**
  - Message E2EE đã commit giữa Alice/Bob trên gateway HTTPS trong allowlist (`whisperchat.lan`, `localhost`, `127.0.0.1`).
  - Biến môi trường `WC_DEMO_DATABASE_ID`, `WC_DEMO_ACCESS_TOKEN` (JWT access token thật) và quyền SQL demo trên DB lab — **KHÔNG** chạy trên DB khác.
  - Snapshot envelope gốc trước khi sửa để khôi phục.

## Các bước

1. Gửi 1 tin E2EE hợp lệ từ Alice → Bob, snapshot envelope gốc (`envelopeHash`), xác nhận DB không chứa plaintext và Bob giải mã đúng.
2. Lật 1 byte lần lượt ở: `payload.ciphertext`, `payload.tag`, `payload.nonce`, `wraps[bob].ciphertext`, `signature`, và sửa `header` (AAD).
3. Với mỗi biến thể:
   - Gửi trực tiếp lên server → server từ chối `400 E2EE_VERIFICATION_FAILED`, không tăng số tin trong DB.
   - Sửa trực tiếp bản ghi đã lưu trong DB → Bob gọi `GET` và `decryptMessage` → báo lỗi chung `E2EE_VERIFICATION_FAILED` (cả bản chưa ký lại lẫn bản ký lại để kiểm tra riêng lớp AES-256-GCM/AAD), không lộ plaintext.
4. Khôi phục envelope gốc → hash khớp ban đầu và Bob giải mã lại bình thường.

## Chạy

### 1. Chế độ `--self-test` (in-process, chạy ngay được)

```sh
node security-demo/c-tamper/run.js --self-test
# Hoặc chạy trực tiếp bằng tsx:
node server/node_modules/tsx/dist/cli.mjs security-demo/c-tamper/self-test.mjs
```

### 2. Chế độ `--demo-only` (gateway thật qua guard)

```sh
# Dry-run: chỉ kiểm tra guard và in kế hoạch
WC_DEMO_DATABASE_ID=lab-1 node security-demo/c-tamper/run.js \
  --demo-only --base-url=https://whisperchat.lan:8443/v1 --confirm-db=lab-1 --dry-run

# Chạy live (cần tích hợp auth thật + SQL fixture role)
WC_DEMO_DATABASE_ID=lab-1 WC_DEMO_ACCESS_TOKEN=<jwt> node security-demo/c-tamper/run.js \
  --demo-only --base-url=https://whisperchat.lan:8443/v1 --confirm-db=lab-1 \
  --chat-id=<chat-uuid> --message-id=<message-uuid>
```

Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa hiện thực (chế độ live chờ tích hợp).

## Expected result

- Ở `--self-test`: toàn bộ 14 assertion in `[PASS]`, JSON tổng kết `"pass":true,"passed":14,"total":14`, exit code `0`.
- Mọi biến thể tamper đều bị server từ chối (`400 E2EE_VERIFICATION_FAILED`) trước commit và bị `decryptMessage` từ chối với cùng lỗi chung (`E2EE_VERIFICATION_FAILED` / UI: `"Không xác thực được tin nhắn"`).
- Sau bước reset, hash trùng khớp bản gốc và Bob giải mã lại đúng tin ban đầu.

## Machine assertions

- [x] baseline commit lưu ciphertext (không chứa plaintext) và Bob giải mã thành công (`--self-test`)
- [x] mọi biến thể (ciphertext, tag, nonce, wrap, signature, header/AAD) bị server reject `400 E2EE_VERIFICATION_FAILED` trước commit (`--self-test`)
- [x] mọi biến thể DB tamper (kể cả khi re-sign cho lớp AEAD/GCM) bị `decryptMessage` reject với cùng generic error `E2EE_VERIFICATION_FAILED` (`--self-test`)
- [x] không plaintext rò ra log/DB/thông báo lỗi (`--self-test`)
- [x] reset trả về hash gốc và giải mã lại thành công (`--self-test`)

## Reset / cleanup

- Chế độ `--self-test` dùng `InMemoryMessageStore`, tự dọn khi tiến trình kết thúc.
- Chế độ `--demo-only`: xem `security-demo/README.md` mục Reset. Report chỉ ghi `requestId` và kết quả đã redact; không ghi password/token/key/plaintext.
