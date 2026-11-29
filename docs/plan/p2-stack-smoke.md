# P2 Stack Smoke Test — Docker Compose + Caddy TLS 1.2/1.3 + Live Auth

Ngày thực hiện: 29/11/2026 · Môi trường: Docker Engine `29.5.3`, Docker Compose `v5.1.4`, Node.js `v22.13.0` (Windows).
Cấu hình TLS áp dụng: `infra/Caddyfile` (`protocols tls1.2 tls1.3`, `Strict-Transport-Security "max-age=31536000"`, `auto_https off`, không phục vụ HTTP).

> Mọi bí mật (`server/.env`, khóa JWT/TLS, mật khẩu, access/refresh token) đều không được in trong báo cáo này.

---

## 1. Kiểm tra khóa bí mật & môi trường

- `infra/secrets/jwt-signing.key`, `infra/secrets/server.key`, `infra/public/ca.crt`, `infra/public/server.crt`, `server/.env` đều đã tồn tại sẵn → giữ nguyên, **không** chạy `-Force`.
- Lệnh kiểm tra khóa JWT ES256:
  ```powershell
  node server/scripts/gen-jwt-key.mjs
  ```
  - Exit code: `1` (kỳ vọng khi khóa đã tồn tại — bảo vệ không ghi đè):
    ```text
    Refusing to overwrite existing key at D:\ForIntern\WhisperChat-Ctere1\infra\secrets\jwt-signing.key. Re-run with --force to rotate.
    ```

---

## 2. Build, khởi động stack và chạy Prisma migration

### 2.1 `docker compose build gateway`
- Exit code: `0`
- Output rút gọn:
  ```text
  #14 [build 5/9] RUN npm run prisma:generate -> Generated Prisma Client (v6.19.3)
  #18 [build 9/9] RUN npm run build -> tsc -p tsconfig.json (DONE 6.1s)
  Image whisperchat-secure-gateway Built
  ```

### 2.2 `docker compose up -d` & `docker compose ps`
- Exit code: `0`
- Output rút gọn:
  ```text
  NAME                           IMAGE                        SERVICE   STATUS                    PORTS
  whisperchat-secure-db-1        postgres:16-bookworm         db        Up 10 seconds (healthy)   5432/tcp
  whisperchat-secure-gateway-1   whisperchat-secure-gateway   gateway   Up 6 seconds (healthy)    3000/tcp
  whisperchat-secure-proxy-1     caddy:2.10-alpine            proxy     Up Less than a second     0.0.0.0:8443->8443/tcp, [::]:8443->8443/tcp
  ```
  *(PostgreSQL `5432/tcp` và Gateway `3000/tcp` chỉ nằm trong mạng Docker nội bộ, không publish ra host/LAN; chỉ Caddy TLS cổng `8443` được publish.)*

### 2.3 `docker compose run --rm gateway npm run migrate`
- Exit code: `0`
- Output rút gọn:
  ```text
  Prisma schema loaded from prisma/schema.prisma
  2 migrations found in prisma/migrations
  Applying migration `20261124000100_attachment_reserved_message_recall_control`
  All migrations have been successfully applied.
  ```

---

## 3. Kiểm tra `/v1/health`, TLS 1.2/1.3, HSTS và chặn HTTP (Q8)

### 3.1 Health endpoint qua HTTPS (xác minh chuỗi bằng CA demo)
```powershell
curl.exe -sS --noproxy "*" --ssl-no-revoke --cacert infra/public/ca.crt --resolve whisperchat.local:8443:127.0.0.1 https://whisperchat.local:8443/v1/health
```
- Exit code: `0`
- Output:
  ```json
  {"status":"ready"}
  ```

### 3.2 Kiểm tra header `Strict-Transport-Security` (`curl -I`)
```powershell
curl.exe -sS --noproxy "*" --ssl-no-revoke --cacert infra/public/ca.crt --resolve whisperchat.local:8443:127.0.0.1 -I https://whisperchat.local:8443/v1/health
```
- Exit code: `0`
- Output:
  ```http
  HTTP/1.1 200 OK
  Alt-Svc: h3=":8443"; ma=2592000
  Content-Length: 18
  Content-Type: application/json; charset=utf-8
  Date: Sun, 29 Nov 2026 09:05:26 GMT
  Referrer-Policy: no-referrer
  Strict-Transport-Security: max-age=31536000
  Via: 1.1 Caddy
  X-Content-Type-Options: nosniff
  ```
  *(Đã có `Strict-Transport-Security: max-age=31536000`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` và đã gỡ header `Server`.)*

### 3.3 Kiểm tra TLS 1.1 bị từ chối
- Bằng `curl.exe --tlsv1.1 --tls-max 1.1`:
  ```powershell
  curl.exe -sS --noproxy "*" --ssl-no-revoke --cacert infra/public/ca.crt --resolve whisperchat.local:8443:127.0.0.1 --tlsv1.1 --tls-max 1.1 https://whisperchat.local:8443/v1/health
  ```
  - Exit code: `35` (TLS handshake bị từ chối):
    ```text
    curl: (35) schannel: next InitializeSecurityContext failed: SEC_E_UNSUPPORTED_FUNCTION (0x80090302)
    ```
- Xác minh thêm ở tầng OpenSSL (Node `tls.connect`) trực tiếp với Caddy:
  - `TLSv1.1` → `connected: false`, `ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION` (`SSL alert number 70` do Caddy trả về)
  - `TLSv1.2` → `connected: true`, cipher `ECDHE-RSA-AES128-GCM-SHA256`
  - `TLSv1.3` → `connected: true`, cipher `TLS_AES_128_GCM_SHA256`

### 3.4 Kiểm tra HTTP thường không được phục vụ
```powershell
curl.exe -sS --noproxy "*" -i http://127.0.0.1:8443/v1/health
```
- Output:
  ```http
  HTTP/1.0 400 Bad Request

  Client sent an HTTP request to an HTTPS server.
  ```
  *(Cổng 80 không publish; gửi HTTP thường vào cổng 8443 bị Caddy từ chối `400`.)*

---

## 4. Đăng ký 2 tài khoản, đăng nhập & `GET /v1/me` thật qua HTTPS

Script: `scripts/smoke-auth.mjs` (dùng `src/security` tạo cặp khóa X25519 + Ed25519 và `src/platform/security/authSigning.js` ký `deviceBundle` + `authProof` theo đúng chuẩn `whisperchat/device-bundle/v1` và `whisperchat/auth-proof/v1`).

```powershell
$env:NODE_EXTRA_CA_CERTS = "infra/public/ca.crt"
node server/node_modules/tsx/dist/cli.mjs scripts/smoke-auth.mjs --base-url=https://localhost:8443/v1
```
- Exit code: `0`
- Output rút gọn (đã loại bỏ hoàn toàn token/mật khẩu/khóa):
  ```text
  [smoke-auth] Target: https://localhost:8443/v1
  [PASS] Register + GET /me (An): userId=04948261-0f98-42df-870c-1dcb875ee34e reg=201 me=200
  [PASS] Register + GET /me (Binh): userId=ac8d87c3-b0ef-4bbd-8c2a-49a7cd261f1e reg=201 me=200
  [PASS] Login + GET /me (An approved device): login=200 me=200
  ```

---

## 5. Dừng stack (giữ nguyên volume và image)

```powershell
docker compose down
```
- Exit code: `0`
- Output:
  ```text
  Container whisperchat-secure-proxy-1 Removed
  Container whisperchat-secure-gateway-1 Removed
  Container whisperchat-secure-db-1 Removed
  Network whisperchat-secure_backend Removed
  ```
  *(Không dùng `-v`, volume `pgdata` và `ciphertext` cùng image `whisperchat-secure-gateway` được giữ nguyên.)*
