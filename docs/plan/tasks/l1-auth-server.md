# l1-auth-server — Lát 1 (Hải) ưu tiên 1, phần SERVER (Opus)

Bối cảnh: Hải chưa làm gì; owner (suThyy) làm hộ phần ưu tiên 1. Repo: D:\ForIntern\WhisperChat-Ctere1, nhánh feat/l1-auth (đã có toàn bộ Lát 2). Một worker khác (Sonnet) làm phần APP của Lát 1 song song trong cùng thư mục — bạn chỉ làm server.

Đọc: docs/plan/02-final-plan.md mục 3 (Auth, phiên) + mục 6 (bảng endpoint auth, rate limit); docs/plan/04-team-split-and-demo.md mục 4.1 (H1–H4) và 7.1; contracts/openapi.yaml (/auth/*, /me, DeviceBundle, DeviceProof, ChallengeRequest/Response, PendingEnrollmentResponse, token responses); contracts/FROZEN.md; server/prisma/schema.prisma (User, Device, DeviceKeyVersion, AuthChallenge, Session, RefreshToken, RateBucket, AuditEvent); server/src/messages/ports.ts (AccessTokenVerifier, DeviceKeyDirectory); server/src/app.ts; server/src/crypto-verification (JCS, base64url, Ed25519 verify — tái dùng).

## Định dạng chữ ký (LEAD chốt — app cũng làm đúng như vậy)
- bundleSignature = Ed25519(ed25519Private, UTF8("whisperchat/device-bundle/v1") || 0x00 || UTF8(JCS({deviceId, keyVersion, x25519Public, ed25519Public}))).
- proof.signature = Ed25519(ed25519Private, UTF8("whisperchat/auth-proof/v1") || 0x00 || UTF8(JCS({challengeId, challenge, purpose, deviceId}))), purpose đúng giá trị đã xin ở /auth/challenge.
- Export 2 hàm `deviceBundleSigningBytes`, `authProofSigningBytes` và thêm vector cố định `server/test/fixtures/auth-signing.vector.json` (khóa test cố định, input, bytes hex, chữ ký) để app đối chiếu.

## Thứ tự làm (cắt từ dưới lên nếu thiếu giờ)
1. `server/src/auth/`, `server/src/sessions/`, `server/src/devices/`:
   - POST /auth/challenge (random 32B, one-use, TTL 60s, gắn purpose), /auth/register (email chuẩn hóa, password 12–128 không truncate, displayName, deviceBundle + proof; verify bundleSignature và proof; role luôn user; thiết bị đầu tiên approved; trả token theo contract), /auth/login (password + proof; thiết bị đã approved → access+refresh; thiết bị lạ → 202 PendingEnrollmentResponse, KHÔNG cấp quyền chat — duyệt thiết bị chưa làm), /auth/refresh (opaque 32 byte + selector, DB chỉ lưu SHA-256; xoay vòng strict trong transaction SELECT FOR UPDATE; token đã dùng bị dùng lại → thu hồi cả family + session, ghi AuditEvent), /auth/logout.
   - Argon2id m=65536,t=3,p=1, salt 16B (argon2 0.44.0); dummy hash khi email không tồn tại; lỗi chung "sai email hoặc mật khẩu"; giới hạn body trước khi băm.
   - JWT ES256 (jose 6.2.18), access 15 phút, claims iss,aud,sub,sid,did,jti,iat,exp, kid allowlist, alg cố định. Khóa ký đọc từ file PEM qua biến môi trường JWT_SIGNING_KEY_FILE. Thêm `server/scripts/gen-jwt-key.mjs` ghi khóa dev vào infra/secrets/ (gitignored). Được sửa compose.yaml (chỉ mount khóa vào gateway + biến môi trường) và server/.env.example.
   - Hiện thực port AccessTokenVerifier (JWT + session active + device approved + user không disabled) và DeviceKeyDirectory (theo user/device/keyVersion, kể cả lịch sử) bằng Prisma.
   - server/src/app.ts: nối 2 port thật vào registerMessaging/registerFilesSlice (ChatDirectory là Lát 3 — giữ fail-closed), đăng ký route auth, THAY khối io.use dùng P0_SOCKET_TOKEN bằng xác thực handshake `auth:{accessToken,protocolVersion:1}` qua AccessTokenVerifier. Sửa server/test/socket-auth.test.ts cho hợp.
2. `server/src/rate-limit/`: token bucket Postgres (RateBucket, transaction nguyên tử), tái dùng được; login 10/10 phút/IP và 5/15 phút/HMAC(email) + trễ lũy tiến 1/2/4/8/16/30s, 429 + Retry-After; register/challenge/refresh theo bảng mục 6. Không khóa vĩnh viễn.
3. GET /me tối thiểu (không trả passwordHash).
4. Test vitest + inject `server/test/auth-*.test.ts`: hash dạng $argon2id$v=19$m=65536,t=3,p=1; 2 user cùng mật khẩu → hash khác; sai mật khẩu/email lạ → cùng lỗi chung; JWT alg ES256 + claims; refresh xoay vòng; dùng lại R1 → family thu hồi, access cũ bị từ chối; proof/bundleSignature sai → từ chối; challenge dùng 2 lần → từ chối; 429 + Retry-After; socket handshake thiếu/sai/hết hạn → từ chối; vector chữ ký khớp. Postgres thật `server/test/auth-store.pg.test.ts` (skip khi không có TEST_DATABASE_URL): container `wc-l1-pgtest` cổng 55433: `docker run -d --rm --name wc-l1-pgtest -e POSTGRES_USER=wctest -e POSTGRES_PASSWORD=wctest-local-only -e POSTGRES_DB=whisperchat_test -p 127.0.0.1:55433:5432 --tmpfs /var/lib/postgresql/data:rw postgres:16-bookworm`, `npx prisma generate`, `npx prisma migrate deploy`. Docker Desktop có thể phải khởi động.

## ĐƯỢC sửa
server/src/{auth,sessions,devices,users,rate-limit,audit}/, server/scripts/gen-jwt-key.mjs, server/src/app.ts (chỉ các chỗ ở mục 1), server/test/auth-*, server/test/session*, server/test/limits*, server/test/socket-auth.test.ts, server/test/fixtures/auth-signing.vector.json, compose.yaml (chỉ phần khóa JWT), server/.env.example.
KHÔNG sửa: server/src/{messages,events,socket,files,jobs,crypto-verification}/ (thiếu gì thì ask), src/ (app — worker khác), contracts/, prisma schema.

## Xong khi
`cd server && npm test` exit 0; `npm run lint` exit 0; `npm run build` exit 0; test pg chạy thật exit 0 (ghi số test); báo cáo ghi đúng các dòng đã đổi trong app.ts, cách chạy gen-jwt-key, biến môi trường mới.

## Luật chung
- Hôm nay 29/11, đã quá hạn đóng băng; mục tiêu xong càng sớm càng tốt (≤3 giờ). Thiếu giờ thì cắt từ dưới lên, báo rõ.
- Repo dùng chung với worker APP (thư mục src/, tests/client/). CHỈ sửa file trong danh sách ĐƯỢC sửa.
- node_modules gốc đang được LEAD cài lại (npm ci); server/node_modules đã có. KHÔNG `npm ci`/`npm install`, KHÔNG thêm dependency (cần → ask).
- KHÔNG docker prune, KHÔNG xóa image/volume/container không phải của mình; dừng container của mình khi xong.
- KHÔNG git commit/push/branch/checkout/stash. KHÔNG chạy server trên cổng 8443. contracts/ và prisma schema: KHÔNG sửa (thiếu → ask).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author ở bất kỳ đâu.
- Không log mật khẩu/khóa/token; lỗi xác thực trả thông báo chung. Comment ít.
- Báo cáo trung thực: lệnh + exit code; phần nào test thật, phần nào chưa chạy.
