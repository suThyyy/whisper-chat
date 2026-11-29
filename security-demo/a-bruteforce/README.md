# a) Brute-force login → 429/Retry-After/backoff (H3)

| | |
|---|---|
| Task | T-06, T-09, T-21 (H3) |
| MASVS group | MASVS-AUTH, MASVS-NETWORK; backend ASVS V2/V11 (rate limiting) |
| Destructive | Không — cần `--demo-only` (hoặc `--self-test` in-process) |
| Endpoint (contract v1.3.0) | `POST /auth/challenge`, `POST /auth/login` |
| Trạng thái | Hoàn chỉnh `--self-test` (in-process gateway + `RateLimiter`) và `--demo-only` (gọi HTTPS gateway qua guard). |

## Giải thích nhanh cho người demo (H3)

- Chứng minh cơ chế **S9 (Rate Limiting)**:
  1. Đăng nhập sai mật khẩu hay email không tồn tại đều trả cùng `401 UNAUTHORIZED` (`"Invalid email or password"`), không lộ sự tồn tại của email.
  2. Mỗi lần đăng nhập sai kích hoạt độ trễ lũy tiến `1 → 2 → 4 → 8 → 16 → 30` giây (`429 RATE_LIMITED` + header `Retry-After`).
  3. Hai token bucket chạy đồng thời: `5/15phút/HMAC(email)` và `10/10phút/IP`, bền vững qua restart gateway (`RateBucket` trên PostgreSQL).
  4. **Không khóa vĩnh viễn tài khoản** (chống DoS khóa tài khoản người khác): sau cửa sổ hồi phục, người dùng thật đăng nhập lại trả `200`.

## Prerequisites

- **Chế độ `--self-test`:** chỉ cần Node ≥ 20 (có `server/node_modules/tsx`), không cần Docker/DB.
- **Chế độ `--demo-only`:** gateway HTTPS đang chạy trong allowlist (`whisperchat.lan`, `localhost`, `127.0.0.1`), truyền `--email=<demo-email>` (hoặc `WC_DEMO_EMAIL`), tin cậy CA lab (`NODE_EXTRA_CA_CERTS=infra/public/ca.crt`).

## Các bước

1. Gửi đăng nhập sai mật khẩu và email không tồn tại → kiểm tra 401 chung.
2. Gửi các lần đăng nhập sai liên tiếp → kiểm tra `429` + header `Retry-After` tăng lũy tiến `1/2/4/8/16s`.
3. Vượt ngưỡng `5/15phút/HMAC(email)` và `10/10phút/IP` → kiểm tra `429 RATE_LIMITED`.
4. Khởi tạo lại gateway trên cùng store (mô phỏng restart) → vẫn bị chặn `429`.
5. Hết cửa sổ, victim đăng nhập đúng → `200`.

## Chạy

### 1. Chế độ `--self-test` (in-process)

```sh
node security-demo/a-bruteforce/run.js --self-test
```

### 2. Chế độ `--demo-only` (gateway thật qua guard)

```sh
# Dry-run: kiểm tra guard và in kế hoạch
node security-demo/a-bruteforce/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 --dry-run

# Chạy live (cần NODE_EXTRA_CA_CERTS=infra/public/ca.crt với CA demo)
NODE_EXTRA_CA_CERTS=infra/public/ca.crt node security-demo/a-bruteforce/run.js \
  --demo-only --base-url=https://whisperchat.lan:8443/v1 --email=an@demo.local
```

Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa đủ tham số live.

## Expected result

- Ở `--self-test`: toàn bộ 6 assertion in `[PASS]`, JSON tổng kết `"pass":true`, exit code `0`.
- `429 RATE_LIMITED` + `Retry-After` nguyên dương, độ trễ tăng dần, không lockout vĩnh viễn, restart không reset limiter.

## Machine assertions

- [x] error body `{code,message,requestId}` trả 401 chung, không tiết lộ email tồn tại (`--self-test`)
- [x] độ trễ lũy tiến `1/2/4/8/16s` tăng dần kèm `429` + `Retry-After` nguyên dương (`--self-test`)
- [x] ngưỡng `5/15phút/HMAC(email)` và `10/10phút/IP` trả `429` (`--self-test`)
- [x] restart không reset bucket (`--self-test`)
- [x] login hợp lệ sau cửa sổ trả `200` (`--self-test`)

## Reset / cleanup

- Chế độ `--self-test` chạy in-memory, tự dọn khi kết thúc.
- Chế độ `--demo-only`: xem `security-demo/README.md` mục Reset. Report chỉ ghi `requestId` và kết quả đã redact; không ghi password/token/key.
