# i) DB Dump — Chứng minh không lộ nội dung, mật khẩu, refresh token & liệt kê metadata

| | |
|---|---|
| Task | P3 (Mục 2.4 / 4 / 5) |
| MASVS group | MASVS-STORAGE, MASVS-CRYPTO, MASVS-AUTH |
| Destructive | Không — cần `--demo-only` (chạy trên DB tạm `wc-i-db-dump` cổng `55445` ở `--self-test`) |
| Endpoint (contract v1.0.0) | `POST /v1/auth/register`, `POST /v1/chats/direct`, `POST /v1/chats/{chatId}/messages`, `POST /v1/auth/refresh` |
| Trạng thái | Hoàn thiện (`--self-test` chạy gateway thật + Postgres tạm `wc-i-db-dump` cổng `55445` + `pg_dump`). |

## Prerequisites
- Docker Engine đang chạy (`postgres:16-bookworm`) cho `--self-test` (dựng container tạm `wc-i-db-dump` với `--rm --tmpfs` ở `127.0.0.1:55445` rồi tự dừng).

## Các bước
1. Tạo dữ liệu thật qua API trên DB tạm: đăng ký Alice & Bob (Argon2id + Ed25519/X25519), kết bạn, tạo direct chat, gửi tin E2EE `wc-e2ee-v1` chứa canary plaintext và xác nhận Bob giải mã đúng.
2. Thực hiện `pg_dump` toàn bộ DB tạm và đọc trực tiếp các bảng `User`, `RefreshToken`, `Message`, `Device`, `Chat`, `Membership`, `AuditEvent`.
3. Kiểm chứng trong bản dump **không** có canary plaintext (cả dạng raw lẫn base64/base64url), **không** có mật khẩu dạng rõ (`$argon2id$...`), **không** có refresh token dạng rõ (chỉ SHA-256 64 ký tự hex).
4. Thử dùng `tokenHash` lấy từ bảng `RefreshToken` (kể cả dạng `selector.tokenHash` lẫn `tokenHash` thuần) gửi vào `POST /v1/auth/refresh` với device proof hợp lệ → bị từ chối `401`.
5. Liệt kê trung thực phần metadata vẫn bị lộ nếu kẻ tấn công chiếm được DB dump.

## Expected result
Dump DB không lộ plaintext tin nhắn, mật khẩu hay refresh token; hash refresh token từ DB bị từ chối 401; metadata bị lộ được liệt kê đầy đủ và trung thực.

## Machine assertions
- [ ] `pg_dump` chứa 0 lần xuất hiện canary plaintext, mật khẩu, hoặc refresh token rõ
- [ ] `User.passwordHash` dùng định dạng `$argon2id$`
- [ ] `RefreshToken.tokenHash` là SHA-256 hex (64 ký tự); thử dùng để `POST /v1/auth/refresh` bị từ chối `401`
- [ ] Báo cáo trung thực danh sách metadata bị lộ (email, displayName, đồ thị bạn bè/nhóm, timestamp, kích thước envelope)

## Chạy
```sh
node security-demo/i-db-dump/run.js --self-test
node security-demo/i-db-dump/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 --dry-run
```
Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa hiện thực.
