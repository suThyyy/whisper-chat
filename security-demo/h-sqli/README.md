# h) SQL Injection resistance & vulnerable control comparison

| | |
|---|---|
| Task | P3 (Mục 2.4 / 5) |
| MASVS group | MASVS-CODE; backend ASVS V5 (parameterized queries) |
| Destructive | Không — cần `--demo-only` (chạy trên DB tạm `wc-h-sqli` cổng `55444` ở `--self-test`) |
| Endpoint (contract v1.0.0) | `GET /v1/users`, `POST /v1/auth/login`, `GET /v1/chats/{chatId}/messages`, `GET /v1/chats` |
| Trạng thái | Hoàn thiện (`--self-test` chạy gateway thật + Postgres tạm `wc-h-sqli` cổng `55444`). |

## Prerequisites
- Docker Engine đang chạy (`postgres:16-bookworm`) cho `--self-test` (dựng container tạm `wc-h-sqli` với `--rm --tmpfs` ở `127.0.0.1:55444` rồi tự dừng).
- Chế độ `--demo-only` cần gateway lab và `WC_DEMO_ACCESS_TOKEN` (hoặc `--token=<jwt>`).

## Các bước
1. Bản đối chứng cố ý ghép chuỗi (**CHỈ nằm trong `self-test.mjs` trên DB tạm `wc-h-sqli`**): chạy truy vấn `LIKE '${input}%'` với payload `' OR '1'='1' --` → trả về toàn bộ user (rò rỉ dữ liệu).
2. Qua gateway thật nối Postgres tạm cổng `55444`:
   - Tìm kiếm (`GET /v1/users?query=...`): payload `' OR '1'='1' --` và `' UNION SELECT ...` → 200 rỗng (không rò dữ liệu), tìm kiếm hợp lệ vẫn trả đúng user.
   - Đăng nhập (`POST /v1/auth/login`): email chứa `' OR '1'='1' --` hoặc `'; DROP TABLE "User"; --` → bị từ chối 400/401, không có token, bảng `"User"` nguyên vẹn.
   - ID (`GET /v1/chats/:chatId/messages`, `/roster`): `chatId` chứa `' OR '1'='1` → 400 `INVALID_ID` trước khi chạm SQL.
   - Cursor (`GET /v1/users?cursor=...`, `GET /v1/chats?cursor=...`, `GET /v1/chats/:chatId/messages?cursor=...`): payload SQLi trong cursor → bị từ chối 400 hoặc tham số hóa an toàn, không lỗi SQL/stack trace.

## Expected result
Truy vấn ghép chuỗi ở bản đối chứng rò rỉ toàn bộ user; gateway thật với Prisma/truy vấn tham số `$1..$n` + kiểm tra UUID/cursor chặn hoàn toàn 4 bề mặt (search, login, ID, cursor).

## Machine assertions
- [ ] Bản đối chứng ghép chuỗi trên DB tạm trả về >= 2 user khi truyền `' OR '1'='1' --`
- [ ] Search qua gateway với payload SQLi trả `200` rỗng (`items.length === 0`)
- [ ] Login qua gateway với payload SQLi trả `400`/`401`, không cấp token, bảng `"User"` còn nguyên
- [ ] Path ID chứa SQLi trả `400` không rò dữ liệu hay lỗi SQL
- [ ] Cursor chứa SQLi trên users/chats/messages trả `400` hoặc không rò dữ liệu

## Chạy
```sh
node security-demo/h-sqli/run.js --self-test
node security-demo/h-sqli/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 --dry-run
```
Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa hiện thực.
