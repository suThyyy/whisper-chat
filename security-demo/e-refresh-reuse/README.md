# e) Refresh token reuse → revoke family + disconnect (H4)

| | |
|---|---|
| Task | T-05, T-09, T-21 (H4) |
| MASVS group | MASVS-AUTH |
| Destructive | Không — cần `--demo-only` (hoặc `--self-test` in-process) |
| Endpoint (contract v1.3.0) | `POST /auth/challenge`, `POST /auth/refresh`, `GET /me`, Socket.IO handshake |
| Trạng thái | Hoàn chỉnh `--self-test` (in-process Fastify + Socket.IO gateway) và `--demo-only` (gọi HTTPS gateway qua guard). |

## Giải thích nhanh cho người demo (H4)

- Chứng minh cơ chế **S4 (JWT ES256 & Refresh Token Rotation + Reuse Detection)**:
  1. Mỗi refresh token chỉ dùng **1 lần duy nhất** (strict rotation): xoay `R1 → R2` trong transaction `SELECT FOR UPDATE`, đánh dấu `R1.usedAt` nhưng giữ bản ghi tới hết vòng đời family để phát hiện dùng lại.
  2. Khi kẻ tấn công phát lại `R1` cũ: server lập tức trả `401`, thu hồi toàn bộ chuỗi (`familyId`) và `Session` S1, ghi `AuditEvent` (`auth.refresh_reuse`, `DENIED`) và ngắt socket của S1 trong `≤ 1s`.
  3. Cả access JWT cũ (`A1`, `A2`) lẫn refresh con `R2` đều bị từ chối `401`.
  4. Phiên độc lập S2 của cùng người dùng **không** bị ảnh hưởng (`GET /v1/me` vẫn trả `200`).

## Prerequisites

- **Chế độ `--self-test`:** chỉ cần Node ≥ 20 (có `server/node_modules/tsx`), không cần Docker/DB.
- **Chế độ `--demo-only`:** gateway HTTPS đang chạy trong allowlist, truyền `--email=<fresh-demo-email>` và `WC_DEMO_PASSWORD` (≥ 12 ký tự), tin cậy CA lab (`NODE_EXTRA_CA_CERTS=infra/public/ca.crt`).

## Các bước

1. Khởi tạo 2 phiên độc lập S1 (`A1`, `R1`, có kết nối Socket.IO) và S2 (`A_s2`, `R_s2`).
2. S1 xoay vòng hợp lệ `R1 → R2` (`200`).
3. Dùng lại `R1` cũ → `401`, thu hồi family + session S1, ghi audit `auth.refresh_reuse`, ngắt socket S1 trong `≤ 1s`.
4. Kiểm tra `A1`, `A2` gọi `GET /v1/me` và mở lại Socket.IO đều bị từ chối (`401` / `UNAUTHORIZED`).
5. Kiểm tra `R2` gọi `POST /v1/auth/refresh` trả `401`.
6. Kiểm tra phiên độc lập S2 gọi `GET /v1/me` vẫn trả `200`.

## Chạy

### 1. Chế độ `--self-test` (in-process)

```sh
node security-demo/e-refresh-reuse/run.js --self-test
```

### 2. Chế độ `--demo-only` (gateway thật qua guard)

```sh
# Dry-run: kiểm tra guard và in kế hoạch
node security-demo/e-refresh-reuse/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 --dry-run

# Chạy live
NODE_EXTRA_CA_CERTS=infra/public/ca.crt WC_DEMO_PASSWORD='Demo-Only-Password-2026!' \
  node security-demo/e-refresh-reuse/run.js \
  --demo-only --base-url=https://whisperchat.lan:8443/v1 --email=demo-e-user@demo.local
```

Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa đủ tham số live.

## Expected result

- Ở `--self-test`: toàn bộ 5 assertion in `[PASS]`, JSON tổng kết `"pass":true`, exit code `0`.
- Family + `sid` S1 bị thu hồi, socket ngắt `≤ 1s`, `A1`/`A2`/`R2` bị từ chối `401`, phiên S2 độc lập trả `200`.

## Machine assertions

- [x] `R1 → R2` xoay vòng trả `200` (`--self-test`)
- [x] reuse `R1` trả `401`, ghi audit `auth.refresh_reuse`, ngắt socket S1 trong `≤ 1s` (`--self-test`)
- [x] stale access JWT (`A1`, `A2`) bị từ chối `401` trên REST và `UNAUTHORIZED` trên Socket.IO (`--self-test`)
- [x] `R2` bị từ chối `401` sau thu hồi family (`--self-test`)
- [x] phiên độc lập S2 trả `200` (`--self-test`)

## Reset / cleanup

- Chế độ `--self-test` chạy in-memory, tự đóng server và socket khi kết thúc.
- Chế độ `--demo-only`: xem `security-demo/README.md` mục Reset. Report chỉ ghi `requestId` và kết quả đã redact; không ghi password/token/key.
