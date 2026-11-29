# Bàn giao Lát 1 — Danh tính, Phiên & Chống tấn công đăng nhập (Hải)

Người làm giúp: suThyy — ngày 29/11/2026

> Tài liệu này tổng hợp toàn bộ phần nền Lát 1 (đăng ký, đăng nhập, JWT ES256, refresh token xoay vòng, Argon2id, rate limit trên PostgreSQL, xác thực Socket.IO và lưu bí mật trong SecureStore) đã được triển khai giúp để Hải nắm chắc cơ chế, tự chạy/demo và tự tin trả lời câu hỏi của giảng viên, đồng thời liệt kê rõ những hạng mục còn lại Hải cần hoàn thiện tiếp.

---

## 1. Bảng "Đã làm giúp" (Ưu tiên 1)

| Task kế hoạch gốc | Cơ chế / Chức năng đã xong | File chính | Lệnh kiểm thử |
|---|---|---|---|
| **T-05** (Auth, Sessions, Devices nền trên server) | **S5 Argon2id** (băm mật khẩu `m=65536 KiB, t=3, p=1`, salt 16 byte, dummy hash); **S4 JWT ES256** (15 phút, `kid` allowlist, kiểm phiên sống trong DB); **S4 Refresh Rotation + Reuse Detection** (opaque `<selector>.<secret>`, chỉ lưu SHA-256, khóa `SELECT FOR UPDATE`, dùng lại → thu hồi cả family + ngắt socket); đăng ký thiết bị đầu tiên `APPROVED`, đăng nhập máy lạ trả `202 pending`; xác thực handshake **Socket.IO** bằng JWT; nối cổng `AccessTokenVerifier` & `DeviceKeyDirectory` sang Lát 2 | `server/src/auth/password.ts`, `jwt.ts`, `signing.ts`, `validation.ts`, `errors.ts`, `service.ts`, `routes.ts`, `store.ts`, `prisma-store.ts`, `memory-store.ts`, `index.ts`<br>`server/src/sessions/refresh-token.ts`, `verifier.ts`, `socket-registry.ts`<br>`server/src/devices/key-directory.ts`<br>`server/src/users/routes.ts` (`GET /v1/me`)<br>`server/src/app.ts` (đăng ký auth + socket handshake)<br>`server/scripts/gen-jwt-key.mjs` | `cd server && npx vitest run test/auth-crypto.test.ts test/auth-flow.test.ts test/socket-auth.test.ts`<br>Postgres thật: `cd server && npx vitest run test/auth-store.pg.test.ts` |
| **T-06** (phần Rate Limit & Audit sanitize) | **S9 Rate Limiting** token bucket lưu bền vững trên PostgreSQL (`RateBucket`), khóa băm `HMAC-SHA256` (không lưu IP/email rõ), trễ lũy tiến `1/2/4/8/16/30s` khi đăng nhập sai, trả `429` + `Retry-After`, không khóa vĩnh viễn tài khoản; lọc trường nhạy cảm trước khi ghi `AuditEvent` | `server/src/rate-limit/limiter.ts`, `prisma-store.ts`, `memory-store.ts`, `index.ts`<br>`server/src/audit/index.ts` | `cd server && npx vitest run test/limits-rate.test.ts`<br>Postgres thật: `cd server && npx vitest run test/auth-store.pg.test.ts` |
| **T-08** (phần Auth Client) & một phần **T-07** (SecureStore + UI Auth) | Gọi API auth gateway (bỏ Firebase khỏi đăng ký/đăng nhập/phiên); ký `deviceBundle` & `authProof` bằng Ed25519; **một phần S6** (lưu khóa riêng thiết bị, refresh token, 32-byte local root key trong `expo-secure-store`, access token chỉ ở RAM, không ghi bí mật vào `AsyncStorage`); single-flight refresh + tự thử lại 1 lần khi `401`; khôi phục phiên lúc mở app; gắn/gỡ Lát 2 qua `setL2SessionProvider` / `clearL2SessionProvider`; màn hình `Login` (có thông báo chờ duyệt `202`), `SignUp`, `Account` (Logout thật), `Profile` (đọc từ context) | `src/api/authApi.js`<br>`src/platform/security/authSigning.js`, `secureStorage.js`, `authSession.js`, `authInput.js`<br>`src/contexts/AuthenticatedUserContext.js`<br>`src/screens/Login.js`, `SignUp.js`, `Account.js`, `Profile.js`<br>`app.config.js` (thêm plugin `expo-secure-store`) | `npx jest --runInBand tests/client/auth`<br>(4 bộ: `auth-api`, `auth-session`, `auth-screens`, `auth-signing`) |
| Một phần **T-09** (Kiểm thử auth/session/limits) | Vector ký dùng chung `server/test/fixtures/auth-signing.vector.json`; bộ test đơn vị, tích hợp route, race condition trên PostgreSQL thật, socket handshake và test phía client | `server/test/auth-crypto.test.ts`, `auth-flow.test.ts`, `auth-store.pg.test.ts`, `limits-rate.test.ts`, `socket-auth.test.ts`, `auth-helpers.ts`<br>`tests/client/auth-api.test.js`, `auth-session.test.js`, `auth-screens.test.js`, `auth-signing.test.js`, `auth-gateway.js` | `cd server && npm test`<br>`npx jest --runInBand tests/client/auth` |

---

## 2. Giải thích chi tiết từng cơ chế

### 2.1 Đăng ký tài khoản & Định dạng ký thiết bị

Khi người dùng đăng ký tài khoản mới (`SignUp.js` → `authSession.register` → `POST /v1/auth/register`):

1. **Kiểm tra đầu vào ở client (`src/platform/security/authInput.js`)**: tên hiển thị `1..100` ký tự, email hợp lệ tối đa `254` ký tự, mật khẩu `12..128` ký tự (đếm theo Unicode code points, không cắt ngắn).
2. **Sinh danh tính thiết bị (`authSession.js`)**:
   - Tạo `deviceId` (UUID v4 từ CSPRNG), `keyVersion = 1`.
   - Sinh hai cặp khóa độc lập bằng `generateDeviceKeys()`: **X25519** (trao đổi khóa E2EE) và **Ed25519** (ký xác thực & ký gói tin). Lưu tạm khóa vào SecureStore ở khe `wc.stage.<deviceId>.1` (để nếu mất mạng sau khi server đã tạo tài khoản, khóa vẫn còn để đăng nhập lại).
3. **Ký tự chứng thực `deviceBundle` (`src/platform/security/authSigning.js` & `server/src/auth/signing.ts`)**:
   - Ghép chuỗi domain, 1 byte NUL (`0x00`), và JSON chuẩn hóa JCS (RFC 8785 — sắp xếp khóa theo thứ tự từ điển, không dư khoảng trắng):
     ```text
     UTF8("whisperchat/device-bundle/v1") || 0x00 || UTF8(JCS({
       "deviceId": "<uuid>",
       "ed25519Public": "<base64url 32B>",
       "keyVersion": 1,
       "x25519Public": "<base64url 32B>"
     }))
     ```
   - Ký bằng khóa riêng Ed25519 của thiết bị → `bundleSignature` (base64url 64 byte). Lưu ý trường tùy chọn `displayName` của thiết bị **không** nằm trong byte được ký.
4. **Xin challenge một lần & ký `proof`**:
   - Client gọi `POST /v1/auth/challenge` với `{ "purpose": "enroll" }`. Server tạo challenge ngẫu nhiên 32 byte, hạn dùng **60 giây** (`CHALLENGE_TTL_MS`), lưu vào bảng `AuthChallenge`.
   - Client ký `proof` bằng Ed25519 theo đúng định dạng:
     ```text
     UTF8("whisperchat/auth-proof/v1") || 0x00 || UTF8(JCS({
       "challenge": "<base64url 32B>",
       "challengeId": "<uuid>",
       "deviceId": "<uuid>",
       "purpose": "enroll"
     }))
     ```
5. **Xử lý phía server (`server/src/auth/service.ts` → `register`)**:
   - Kiểm tra rate limit (`3/giờ/IP`), giới hạn body **16 KiB** (`MAX_AUTH_BODY_BYTES`), parse JSON nghiêm ngặt (`parseStrictJson`) và `assertExactKeys` (chặn mọi trường lạ như `role: "admin"`).
   - Xác minh `bundleSignature` bằng Ed25519 nghiêm ngặt (RFC 8032, `zip215: false`).
   - Tiêu thụ challenge nguyên tử (`UPDATE "AuthChallenge" SET "usedAt" = now WHERE id = ... AND purpose = 'enroll' AND usedAt IS NULL AND expiresAt > now RETURNING "challengeHash"`), rồi xác minh chữ ký `proof`.
   - Băm mật khẩu bằng **Argon2id**, rồi chạy 1 giao dịch PostgreSQL tạo đồng thời: `User` (`globalRole = USER`), `Device` đầu tiên trạng thái **`APPROVED`**, `DeviceKeyVersion` (`keyVersion = 1`), `Session`, và `RefreshToken` đầu tiên.
   - Phát hành Access JWT ES256, ghi `AuditEvent` (`auth.register`, `ALLOWED`), trả `201`.
6. **Hoàn tất trên app (`completeSignIn`)**:
   - Giữ `accessToken` **chỉ trên RAM**.
   - Gọi `GET /v1/me` để lấy `userId` (UUID từ server).
   - Lưu bí mật vào `expo-secure-store` (chế độ `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`):
     - `wc.dev.<uid>.<deviceId>.<kv>`: cặp khóa riêng thiết bị
     - `wc.rt.<uid>.<deviceId>`: refresh token
     - `wc.root.<uid>.<deviceId>`: 32-byte local root key (mã hóa outbox/cache)
     - `wc.current`: con trỏ phiên hiện tại để khôi phục khi mở lại app
     - `wc.idx.<sha256(email)>`: ánh xạ email → thiết bị (để đăng nhập lại dùng đúng máy này)
   - Xóa khe tạm `wc.stage.*` và gọi `setL2SessionProvider(...)` để bật tầng nhắn tin Lát 2.

```mermaid
sequenceDiagram
  autonumber
  participant App as App (authSession)
  participant GW as Gateway (AuthService)
  participant DB as PostgreSQL

  App->>App: Sinh deviceId + cặp khóa X25519 & Ed25519 (lưu tạm wc.stage.*)
  App->>GW: POST /v1/auth/challenge { purpose: "enroll" }
  GW->>DB: INSERT AuthChallenge (32B random, TTL 60s)
  GW-->>App: 201 { challengeId, challenge, expiresAt }
  App->>App: Ký deviceBundle ("whisperchat/device-bundle/v1") & proof ("whisperchat/auth-proof/v1")
  App->>GW: POST /v1/auth/register { email, password, displayName, deviceBundle, proof }
  GW->>DB: Kiểm rate limit (3/h/IP) & tiêu thụ challenge 1 lần
  GW->>GW: Verify Ed25519 (bundle + proof) & băm Argon2id
  GW->>DB: Transaction: User(USER) + Device(APPROVED) + KeyV1 + Session + RefreshToken(SHA-256)
  GW-->>App: 201 { accessToken, refreshToken, accessExpiresAt, sessionId, deviceId }
  App->>GW: GET /v1/me (Bearer accessToken)
  GW-->>App: 200 { id, displayName, about, createdAt }
  App->>App: Lưu secrets vào SecureStore (wc.dev/rt/root), xóa wc.stage.*, gọi setL2SessionProvider()
```

---

### 2.2 Đăng nhập (thiết bị cũ vs thiết bị mới chờ duyệt)

Luồng đăng nhập (`Login.js` → `authSession.login` → `POST /v1/auth/login`):

1. Client tra `wc.idx.<sha256(email)>` trong SecureStore:
   - Nếu máy này từng đăng ký/đăng nhập tài khoản đó → lấy lại `deviceId` và cặp khóa cũ.
   - Nếu là máy mới → sinh `deviceId` + cặp khóa mới, lưu tạm ở `wc.stage.*`.
2. Xin challenge với `purpose: "login"`, ký `deviceBundle` và `proof`.
3. Trên server (`AuthService.login`):
   - Kiểm tra độ trễ lũy tiến theo email (`assertNoLoginDelay`) và trừ 2 bucket rate limit đồng thời: `10/10phút/IP` và `5/15phút/HMAC(email)`.
   - Tìm user theo email chuẩn hóa (`trim().toLowerCase()`). Nếu có user thì gọi `argon2.verify(user.passwordHash, password)`; nếu **không có user** vẫn chạy `verifyDummy(password)` tốn chi phí Argon2id tương đương để tránh lộ email qua thời gian phản hồi.
   - Nếu sai mật khẩu, không có user, hoặc tài khoản bị vô hiệu (`disabledAt`/`deletedAt != null`): ghi tăng số lần lỗi (`loginFailed`), ghi `AuditEvent` (`FAILED`), trả **`401 UNAUTHORIZED`** với thông điệp duy nhất `"Invalid email or password"`.
   - Xác minh chữ ký `bundleSignature`, kiểm tra thiết bị chưa bị `REVOKED` và thuộc đúng user (nếu đã tồn tại thì khóa công khai phải khớp khóa hiện tại), tiêu thụ và xác minh `proof` (`purpose: "login"`).
   - Nếu hợp lệ: xóa bộ đếm lỗi login (`loginSucceeded`), rồi rẽ 2 nhánh:
     - **Nhánh A — Thiết bị đã `APPROVED`**: tạo `Session` + `RefreshToken` mới, phát hành Access JWT, trả **`200`** + tokens.
     - **Nhánh B — Thiết bị mới hoặc đang `PENDING`**: tạo bản ghi `Device` trạng thái `PENDING` (hoặc gia hạn enrollment nếu đã pending) với `enrollmentId` hạn 24 giờ, **không cấp bất kỳ token nào**, trả **`202`**. Trên app, `Login.js` hiển thị khung cảnh báo *"Thiết bị mới cần được duyệt"*, giữ nguyên khóa ở `wc.stage.*` để sau khi được thiết bị cũ duyệt thì đăng nhập lại bằng đúng `deviceId` đó.

```mermaid
flowchart TD
  A["Client: POST /v1/auth/login + deviceBundle + proof"] --> B{"Đang trong login delay hoặc hết bucket IP/email?"}
  B -- Có --> R429["Trả 429 + Retry-After"]
  B -- Không --> C["Tìm user + Argon2id verify / verifyDummy"]
  C --> D{"User hợp lệ, đúng mật khẩu, chữ ký & proof đúng?"}
  D -- Sai --> E["Ghi loginFailed + Audit FAILED"] --> R401["Trả 401 chung: Invalid email or password"]
  D -- Đúng --> F["loginSucceeded: xóa bộ đếm lỗi"]
  F --> G{"Thiết bị đã APPROVED?"}
  G -- Có --> H["Tạo Session + RefreshToken + ES256 JWT"] --> R200["Trả 200 + Tokens, App bật Lát 2"]
  G -- "Chưa / Máy mới" --> I["Lưu/gia hạn Device PENDING (enrollmentId 24h)"] --> R202["Trả 202 Pending — KHÔNG cấp token"]
```

---

### 2.3 Access JWT ES256 (15 phút) và các claim

Triển khai tại `server/src/auth/jwt.ts` và `server/src/sessions/verifier.ts`:

- **Thuật toán & Khóa**: ký bất đối xứng **ES256** (ECDSA trên đường cong P-256 / `prime256v1`) bằng thư viện `jose`. Khóa riêng lưu ở định dạng PKCS#8 PEM ngoài repo (`JWT_SIGNING_KEY_FILE`), tách biệt hoàn toàn với khóa TLS và khóa E2EE.
- **Header JWT**:
  - `alg`: `"ES256"` (khóa cứng, không chấp nhận `HS256` hay `none`)
  - `typ`: `"JWT"`
  - `kid`: 16 ký tự đầu base64url của `SHA-256(SPKI DER của khóa công khai)` — server chỉ verify các `kid` có trong bảng allowlist `verifyKeys`.
- **Payload Claims bắt buộc**:
  - `iss`: `"whisperchat-gateway"`
  - `aud`: `"whisperchat-api"`
  - `sub`: `userId` (UUID)
  - `sid`: `sessionId` (UUID)
  - `did`: `deviceId` (UUID)
  - `jti`: UUID duy nhất cho từng token
  - `iat`, `exp`: thời điểm cấp và hết hạn (giây Unix), cưỡng chế `exp - iat <= 900` (tối đa **15 phút**).
  - Không chứa mật khẩu và không tin `role` từ phía client.
- **Kiểm tra hai lớp (không chỉ kiểm chữ ký)**:
  - `SessionAccessTokenVerifier.verifyAccessToken` kiểm chữ ký/hạn JWT trước, sau đó truy vấn trực tiếp DB (`isSessionUsable`) để chắc chắn `Session.active = true`, `Session.expiresAt > now`, `Device.status = 'APPROVED'` thuộc đúng `userId`, và `User.disabledAt/deletedAt IS NULL`.
  - Nhờ vậy, khi thu hồi phiên/đăng xuất/khóa tài khoản, access token cũ **bị chặn ngay lập tức**, không phải chờ hết 15 phút.
- **Phía app**: access token chỉ giữ trong biến RAM (`access` trong `authSession.js`), không bao giờ lưu vào SecureStore hay AsyncStorage.

---

### 2.4 Refresh Token xoay vòng & Phát hiện dùng lại (Reuse Detection)

Triển khai tại `server/src/sessions/refresh-token.ts`, `server/src/auth/service.ts` (`refresh`), `server/src/auth/prisma-store.ts` (`rotateRefresh`) và `src/platform/security/authSession.js`:

- **Cấu trúc token**: `<selector>.<secret>`
  - `selector`: 16 byte ngẫu nhiên (22 ký tự base64url) — dùng để tra nhanh bản ghi trong DB.
  - `secret`: 32 byte ngẫu nhiên (43 ký tự base64url) — **DB chỉ lưu `tokenHash = SHA-256(secret)` dạng hex 64 ký tự**, không bao giờ lưu token gốc; khi kiểm tra so sánh bằng `timingSafeEqual`.
- **Thời hạn**:
  - Cả chuỗi (`familyId` / `Session`): tối đa tuyệt đối **30 ngày** (`SESSION_MAX_MS`).
  - Mỗi refresh token lẻ: hạn nhàn rỗi **7 ngày** (`REFRESH_IDLE_MS`), không vượt quá `Session.expiresAt`.
- **Xoay vòng nguyên tử (`SELECT ... FOR UPDATE`)**:
  1. Client xin challenge `purpose: "refresh"`, ký `proof` bằng Ed25519 của thiết bị, gửi `POST /v1/auth/refresh { refreshToken, proof }`.
  2. Server kiểm rate limit (`30/5phút/IP` và `10/phút/familyId`) và so `tokenHash`.
  3. **Kiểm tra dùng lại sớm**: nếu bản ghi đã có `usedAt != null` (dù kèm challenge bị phát lại), server chạy ngay nhánh thu hồi trong `rotateRefresh`.
  4. Mở giao dịch PostgreSQL khóa dòng `RefreshToken` (`FOR UPDATE`) và `Session` (`FOR UPDATE OF s`):
     - Nếu `token.usedAt` đã có giá trị (**phát hiện dùng lại R1 sau khi đã xoay sang R2**, kể cả hai request chạy song song): đánh dấu `revokedAt = now` cho **toàn bộ `RefreshToken` cùng `familyId`**, đặt `Session.active = false` (`revokeReason = 'refresh_reuse'`), ghi `AuditEvent` (`auth.refresh_reuse`, `DENIED`), trả `401`, và gọi **`disconnector.disconnectSession(sessionId, 'refresh_reuse')`** ngắt ngay mọi socket của phiên đó. Các phiên khác (ví dụ S2) **không bị ảnh hưởng**.
     - Nếu token chưa dùng, chưa bị thu hồi, chưa hết hạn và session/device/user hợp lệ: đặt `usedAt = now` (giữ bản ghi lại đến hết vòng đời family để bắt dùng lại), chèn token con mới (`parentId = token.id`, cùng `familyId`), cập nhật `Session.lastSeenAt`, phát hành cặp Access JWT + Refresh Token mới.
- **Phía app (`authSession.js`)**:
  - **Single-flight (`refreshInFlight`)**: nếu nhiều API gọi cùng lúc khi access token hết hạn (hoặc còn dưới 30 giây `EXPIRY_SKEW_MS`), app chỉ gửi **đúng 1 request** `/v1/auth/refresh` dùng chung kết quả, tránh tự gây lỗi reuse do race condition.
  - **`authorizedRequest`**: khi gặp `401`, thực hiện refresh 1 lần rồi thử lại đúng 1 lần duy nhất. Nếu `/v1/auth/refresh` trả `401`/`409`, app tự đăng xuất cục bộ (xóa `wc.rt.*`, `wc.current`, gọi `clearL2SessionProvider()`).

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (hoặc Kẻ tấn công)
  participant GW as Gateway (AuthService)
  participant DB as PostgreSQL (FOR UPDATE)
  participant WS as SessionSocketRegistry

  Note over C,DB: 1) Xoay vòng bình thường: R1 -> R2
  C->>GW: POST /v1/auth/refresh { R1, proof(refresh) }
  GW->>DB: Lock RefreshToken(R1) & Session FOR UPDATE
  DB->>DB: R1.usedAt = now; INSERT R2 (parent=R1, cùng familyId)
  GW-->>C: 200 { A2, R2 }

  Note over C,WS: 2) Phát hiện dùng lại R1 cũ
  C->>GW: POST /v1/auth/refresh { R1 cũ, proof }
  GW->>DB: Lock RefreshToken(R1) & Session FOR UPDATE -> thấy R1.usedAt != NULL!
  DB->>DB: Revoke toàn bộ RefreshToken cùng familyId, Session.active=false, ghi AuditEvent
  GW->>WS: disconnectSession(sessionId, 'refresh_reuse')
  WS-->>C: emit('session.revoked') + socket.disconnect(true)
  GW-->>C: 401 UNAUTHORIZED (A1, A2, R2 đều vô hiệu; phiên S2 khác vẫn sống)
```

---

### 2.5 Băm mật khẩu bằng Argon2id

Triển khai tại `server/src/auth/password.ts`:

- **Tham số đang dùng**:
  - `type`: `argon2id`
  - `memoryCost`: `65536` KiB (**64 MiB**)
  - `timeCost`: `3` vòng lặp
  - `parallelism`: `1` luồng
  - `hashLength`: `32` byte
  - `salt`: `16` byte ngẫu nhiên từ `crypto.randomBytes(16)` cho mỗi lần băm
  - Chuỗi lưu DB dạng PHC: `$argon2id$v=19$m=65536,t=3,p=1$<salt>$<hash>`
- **Vì sao chọn Argon2id và những bảo vệ đi kèm**:
  - **Chống brute-force bằng GPU/ASIC**: đòi hỏi 64 MiB RAM cho mỗi lần băm nên GPU không thể chạy song song hàng triệu phép thử như với SHA-256/MD5 (vượt chuẩn sàn tối thiểu OWASP là 19 MiB / t=2 / p=1).
  - **Chống rainbow table**: mỗi mật khẩu có salt 16 byte riêng nên 2 tài khoản cùng mật khẩu vẫn cho 2 chuỗi hash hoàn toàn khác nhau.
  - **Không cắt ngắn mật khẩu**: cho phép 12–128 ký tự Unicode và băm trọn vẹn (khác bcrypt cắt ở 72 byte).
  - **Chống DoS & timing attack**: kiểm body limit 16 KiB và rate limit **trước** khi gọi Argon2id; khi đăng nhập với email không tồn tại vẫn chạy `verifyDummy` để thời gian phản hồi không tiết lộ email có tồn tại hay không.

---

### 2.6 Rate Limiting (Token Bucket PostgreSQL) & Trễ lũy tiến

Triển khai tại `server/src/rate-limit/limiter.ts` và `server/src/rate-limit/prisma-store.ts`:

- **Bền vững & nguyên tử trên PostgreSQL (`RateBucket`)**:
  - Mỗi lượt kiểm tra chạy trong 1 transaction: `INSERT ... ON CONFLICT DO NOTHING` → `SELECT ... FOR UPDATE` → tính lượng token hồi theo thời gian (`bucketStep`) → `UPDATE`. Nhờ khóa dòng, nhiều request song song không thể cùng tiêu đồng token cuối; **restart container gateway không làm reset bộ đếm**.
- **Ẩn PII bằng HMAC-SHA256**:
  - Khóa `keyHash` trong bảng `RateBucket` là `HMAC-SHA256(hmacKey, ruleName || 0x00 || value)` (64 ký tự hex), nên DB không lưu IP hay email dạng rõ.
- **Các mức giới hạn đang áp dụng (`RULES`)**:

| Rule | Đối tượng | Hạn mức |
|---|---|---|
| `auth.challenge.ip` | `POST /v1/auth/challenge` | 20 lần / 1 phút / IP |
| `auth.register.ip` | `POST /v1/auth/register` | 3 lần / 1 giờ / IP |
| `auth.login.ip` | `POST /v1/auth/login` | 10 lần / 10 phút / IP |
| `auth.login.email` | `POST /v1/auth/login` | 5 lần / 15 phút / HMAC(email) |
| `auth.refresh.ip` | `POST /v1/auth/refresh` | 30 lần / 5 phút / IP |
| `auth.refresh.family` | `POST /v1/auth/refresh` | 10 lần / 1 phút / familyId |
| `auth.logout.sid` | `POST /v1/auth/logout` | 10 lần / 1 phút / sessionId |
| `me.get.uid` | `GET /v1/me` | 60 lần / 1 phút / userId |

- **Trễ lũy tiến khi đăng nhập sai (`LOGIN_DELAYS_SECONDS`)**:
  - Mỗi lần login thất bại liên tiếp cho cùng `HMAC(email)`, server ghi số lần sai và đặt `blockedUntil = now + delay` theo bậc **`1 → 2 → 4 → 8 → 16 → 30` giây** (chặn trần 30s).
  - Nếu thử lại trong lúc đang bị trễ hoặc hết bucket, server trả HTTP **`429`**, header `Retry-After` và JSON `{ code: "RATE_LIMITED", message: "Too many requests", requestId, retryAfterSeconds }`.
  - Bộ đếm lỗi tự reset sau 15 phút (`900s`) hoặc ngay khi đăng nhập đúng (`loginSucceeded`). Tài khoản **không bao giờ bị khóa vĩnh viễn** để tránh kẻ xấu lợi dụng DoS khóa tài khoản người khác.

---

### 2.7 Xác thực Socket.IO Handshake bằng JWT

Triển khai tại `server/src/app.ts` và `server/src/sessions/socket-registry.ts`:

- **Cấu hình chặt**: Socket.IO chỉ cho phép `transports: ['websocket']`, `allowUpgrades: false`, `serveClient: false`, `maxHttpBufferSize: 8 KiB`.
- **Handshake (`io.use`)**:
  - Client phải truyền đúng 2 trường trong `socket.handshake.auth`: `{ accessToken, protocolVersion: 1 }` (không đặt token trên URL/query; dư trường hoặc sai phiên bản đều bị từ chối với `UNAUTHORIZED`).
  - Server gọi `auth.verifier.verifyAccessTokenWithClaims(accessToken)` (kiểm cả chữ ký ES256 lẫn phiên sống trong DB), rồi lưu `socket.data.auth = claims`.
- **Quản lý vòng đời kết nối (`SessionSocketRegistry`)**:
  - Khi kết nối vào (`io.on('connection')`), server gắn socket vào tập theo `sessionId`, phát sự kiện gợi ý `session.expiring { expiresAt }` và đặt hẹn giờ tự phát `session.revoked { sessionId, reason: 'access_expired' }` + ngắt kết nối đúng thời điểm JWT hết hạn (không đợi gói tin tiếp theo).
  - Khi có sự kiện thu hồi (`logout`, `refresh_reuse`, hoặc thu hồi phiên/thiết bị), `disconnectSession(sessionId, reason)` phát `session.revoked` và gọi `socket.disconnect(true)` ngay lập tức.

---

### 2.8 Cách Auth (Lát 1) nối vào Lát 2 (Tin nhắn & Mật mã)

- **Phía Server (`server/src/app.ts`, `server/src/messages/ports.ts`)**:
  - `registerAuth(...)` trả về `AuthSlice` chứa 2 bộ chuyển đổi cài đặt sẵn các interface cổng của Lát 2:
    1. `auth.verifier` (`SessionAccessTokenVerifier` → `AccessTokenVerifier`): được truyền thẳng vào `registerMessaging(...)` và `registerFilesSlice(...)` để mọi route nhắn tin/tệp xác thực Bearer JWT ES256 + trạng thái phiên thật trong DB.
    2. `auth.deviceKeys` (`StoreDeviceKeyDirectory` → `DeviceKeyDirectory`): đọc bảng `Device` + `DeviceKeyVersion` (bao gồm cả các `keyVersion` lịch sử) để Lát 2 xác minh chữ ký Ed25519 của từng gói tin/lệnh thu hồi.
- **Phía App (`src/platform/security/authSession.js`, `src/services/l2Session.js`)**:
  - Ngay khi đăng ký, đăng nhập (`200`) hoặc khôi phục phiên (`restore`) thành công, `authSession` gọi **`setL2SessionProvider(...)`** cung cấp 5 hàm cho tầng chat Lát 2:
    - `getAccessToken()` (tự refresh nếu sắp hết hạn trong 30 giây)
    - `getApiBaseUrl()` / `getSocketUrl()`
    - `getDeviceIdentity()` (`{ userId, deviceId, keyVersion, keys, displayName }`)
    - `getLocalStorageKey()` (khóa gốc 32 byte từ SecureStore để mã hóa outbox/cache cục bộ)
  - Khi đăng xuất hoặc phiên bị từ chối (`401`/`409` lúc refresh), `authSession` gọi **`clearL2SessionProvider()`** để gỡ tầng chat và tăng `generation`.

---

## 3. Cách cài đặt & chạy

### 3.1 Tạo khóa ký JWT ES256

Chạy từ thư mục gốc repo (tạo khóa EC P-256 PKCS#8 PEM tại `infra/secrets/jwt-signing.key`, quyền `0600`):

```powershell
node server/scripts/gen-jwt-key.mjs
```

- Script mặc định **từ chối ghi đè** khóa cũ để tránh vô tình làm hỏng token đang chạy; muốn xoay khóa thì thêm `--force`, hoặc đổi đường dẫn bằng `--out <đường_dẫn>`.
- Không bao giờ commit thư mục `infra/secrets/` lên git.

### 3.2 Cấu hình biến môi trường

1. **Server**: tạo `server/.env` từ `server/.env.example`:
   ```env
   POSTGRES_DB=whisperchat
   POSTGRES_USER=whisperchat
   POSTGRES_PASSWORD=<mật_khẩu_ngẫu_nhiên>
   DATABASE_URL=postgresql://whisperchat:<mật_khẩu_url_encoded>@db:5432/whisperchat?schema=public
   JWT_SIGNING_KEY_FILE=/run/secrets/jwt-signing.key
   RATE_LIMIT_HMAC_KEY=<chuỗi_hex_ngẫu_nhiên_32_byte>
   GATEWAY_HOST=whisperchat.local
   GATEWAY_PORT=8443
   LOG_LEVEL=info
   ```
   - Lưu ý: khi `DATABASE_URL` được đặt, `server/src/app.ts` **bắt buộc** phải có `JWT_SIGNING_KEY_FILE` (thiếu sẽ báo lỗi khởi động). Nếu bỏ trống `RATE_LIMIT_HMAC_KEY`, server tự suy ra từ khóa JWT, nhưng nên đặt riêng và cố định để giữ nguyên bucket khi xoay khóa JWT.
2. **App**: đặt `EXPO_PUBLIC_GATEWAY_HOST` trỏ tới máy chạy gateway (mặc định nếu không đặt là `10.0.2.2` dành cho Android Emulator → API `https://10.0.2.2:8443/v1`, Socket `https://10.0.2.2:8443`).

### 3.3 Chạy Docker Compose

Yêu cầu đã có sẵn `infra/secrets/jwt-signing.key` (mục 3.1) cùng chứng chỉ TLS (`infra/public/server.crt`, `infra/secrets/server.key`, `infra/Caddyfile`):

```powershell
docker compose up -d --build
docker compose exec gateway npm run migrate
```

Kiểm tra gateway qua Caddy TLS (cổng `8443` — thay `--cacert infra/public/ca.crt` bằng CA riêng của nhóm):

```powershell
curl --cacert infra/public/ca.crt https://localhost:8443/v1/health
# Kỳ vọng: {"status":"ready"}
```

### 3.4 Các lệnh chạy test

1. **Toàn bộ test server (Vitest, in-memory)**:
   ```powershell
   cd server
   npm test
   ```
   Chạy riêng các bộ test của Lát 1:
   ```powershell
   cd server
   npx vitest run test/auth-crypto.test.ts test/auth-flow.test.ts test/limits-rate.test.ts test/socket-auth.test.ts
   ```

2. **Test tích hợp PostgreSQL thật (`server/test/auth-store.pg.test.ts`) với container Postgres tạm**:
   > Lưu ý: file test tự kiểm tra tên DB phải **kết thúc bằng `_test`** (ví dụ `whisperchat_test`), nếu không sẽ tự bỏ qua để tránh `TRUNCATE` nhầm dữ liệu thật. Hiện `npm run test:pg` trong `server/package.json` chưa bao gồm `auth-store.pg.test.ts`, nên gọi trực tiếp file test như sau:

   ```powershell
   # 1. Mở Postgres tạm cổng 55432
   docker run --rm --name wc-pg-test `
     -e POSTGRES_USER=wc -e POSTGRES_PASSWORD=wc -e POSTGRES_DB=whisperchat_test `
     -p 55432:5432 -d postgres:16-bookworm

   # 2. Chạy migration & test auth-store.pg.test.ts
   cd server
   $env:DATABASE_URL="postgresql://wc:wc@127.0.0.1:55432/whisperchat_test?schema=public"
   $env:TEST_DATABASE_URL=$env:DATABASE_URL
   npx prisma migrate deploy
   npx vitest run test/auth-store.pg.test.ts

   # 3. Dọn container tạm
   docker stop wc-pg-test
   ```

3. **Test Auth phía App (Jest)**:
   Chạy từ thư mục gốc repo:
   ```powershell
   npx jest --runInBand tests/client/auth
   ```
   Hoặc:
   ```powershell
   node node_modules/jest/bin/jest.js --runInBand tests/client/auth
   ```

---

## 4. Hướng dẫn demo H1–H4

> Chuẩn bị trước khi demo: bật `docker compose up -d`, đảm bảo migration đã chạy. Nếu chạy `curl` vào Caddy TLS nội bộ, truyền `--cacert infra/public/ca.crt` (nếu test trực tiếp cổng nội bộ gateway trong mạng local thì dùng `http://127.0.0.1:3000`).

### H1 — Đăng ký & kiểm chứng Argon2id (S5)

1. Mở app, đăng ký 2 tài khoản **An** (`an@demo.local`) và **Bình** (`binh@demo.local`) với **cùng một mật khẩu** (ví dụ `MatKhauDemo-2026!`, đủ 12–128 ký tự).
2. Mở terminal soi bảng `User` trong PostgreSQL:
   ```powershell
   docker compose exec db psql -U whisperchat -d whisperchat `
     -c 'SELECT id, "normalizedEmail", "passwordHash", "globalRole" FROM "User";'
   ```
3. **Điểm phải chỉ cho giảng viên**:
   - Cột `passwordHash` có đúng tiền tố `$argon2id$v=19$m=65536,t=3,p=1$<salt>$<hash>`.
   - Dù An và Bình nhập **cùng mật khẩu**, hai chuỗi hash hoàn toàn khác nhau nhờ salt 16 byte ngẫu nhiên.
   - `globalRole` mặc định là `USER` (dù kẻ xấu cố chèn `"role": "admin"` vào body vẫn bị từ chối `400`).

### H2 — Đăng nhập & soi Access JWT ES256 (S4)

1. Đăng nhập An thành công (hoặc dùng `accessToken` trả về từ `POST /v1/auth/login`).
2. Dán `accessToken` vào `https://jwt.io` (hoặc giải mã offline ngay trong terminal để không đưa token lên mạng):
   ```powershell
   node -e "const t=process.argv[1].split('.'); console.log('HEADER:', Buffer.from(t[0],'base64url').toString()); console.log('PAYLOAD:', Buffer.from(t[1],'base64url').toString());" "<ACCESS_TOKEN>"
   ```
3. **Điểm phải chỉ cho giảng viên**:
   - Header có `"alg": "ES256"` và `"kid"` khớp allowlist server.
   - Payload có đủ `iss: "whisperchat-gateway"`, `aud: "whisperchat-api"`, `sub` (userId), `sid` (sessionId), `did` (deviceId), `jti`, `iat`, `exp` với `exp - iat = 900` (15 phút).
   - Không có mật khẩu hay quyền tin từ client.

### H3 — Brute-force & Rate Limit bền vững (S9 — Demo a)

> **Lưu ý quan trọng**: `security-demo/a-bruteforce/run.js` hiện **chỉ là khung skeleton** (ném lỗi `notImplemented('scenario a pending T-21')`), **chưa có script demo tự động** — đây là một mục **còn lại Hải cần viết** (xem mục 6).

**Cách demo thủ công hiện tại bằng `curl` + `psql` (và chạy kiểm chứng tự động bằng Vitest)**:

1. **Chứng minh token bucket + `429 Retry-After` + bền vững qua restart bằng `curl`** (dùng `POST /v1/auth/challenge`, hạn mức `20/phút/IP`):
   ```powershell
   1..21 | ForEach-Object {
     $code = curl.exe -s -o NUL -w "%{http_code}" --cacert infra/public/ca.crt `
       -X POST https://localhost:8443/v1/auth/challenge `
       -H "Content-Type: application/json" -d '{"purpose":"login"}'
     Write-Host "Lan $_ -> HTTP $code"
   }
   ```
   Lần 1..20 trả `201`, lần 21 trả `429`. Gọi kèm `-i` để giảng viên thấy header `retry-after` và JSON `{"code":"RATE_LIMITED","retryAfterSeconds":...}`.
2. **Soi bảng `RateBucket` trong Postgres**:
   ```powershell
   docker compose exec db psql -U whisperchat -d whisperchat `
     -c 'SELECT "keyHash", tokens, capacity, "blockedUntil" FROM "RateBucket";'
   ```
   Chỉ ra `keyHash` là chuỗi hex 64 ký tự (HMAC-SHA256), không lộ IP hay email.
3. **Chứng minh sống sót qua restart gateway**:
   ```powershell
   docker compose restart gateway
   curl.exe -i --cacert infra/public/ca.crt -X POST https://localhost:8443/v1/auth/challenge `
     -H "Content-Type: application/json" -d '{"purpose":"login"}'
   ```
   Vẫn trả **`429`** ngay sau khi khởi động lại!
4. **Chứng minh nhánh login sai (`10/10phút/IP`, `5/15phút/HMAC(email)`, trễ lũy tiến `1/2/4/8/16/30s`, tự hồi phục)**:
   - Vì `/v1/auth/login` yêu cầu `deviceBundle` + `proof` ký Ed25519 hợp lệ cho từng lần thử (hoặc chỉ cần body hợp lệ cấu trúc), trước khi viết xong `security-demo/a-bruteforce/run.js` có thể chạy trực tiếp test thật đã có:
     ```powershell
     cd server
     npx vitest run test/limits-rate.test.ts
     ```
   - Hoặc thử gõ sai mật khẩu liên tiếp ngay trên màn hình `Login` của app để giảng viên thấy thông báo `"Too many attempts. Try again in X seconds."` tăng dần, rồi sau cửa sổ vẫn đăng nhập lại bình thường.

### H4 — Refresh Token Rotation & Reuse Detection (S4 — Demo e)

> **Lưu ý quan trọng**: `security-demo/e-refresh-reuse/run.js` hiện **chỉ là khung skeleton** (ném lỗi `notImplemented('scenario e pending T-21')`), **chưa có script demo tự động** — đây là mục **còn lại Hải cần viết** (xem mục 6).

**Cách demo thủ công bằng `curl` (kết hợp ký `proof` bằng `node` ngắn gọn)**:

1. **Chuẩn bị 2 phiên S1 (`A1`, `R1`) và S2 (`A2_s2`, `R2_s2`)** của cùng 1 user (có thể kết nối thêm 1 client Socket.IO bằng `A1`).
2. **Xoay vòng hợp lệ `R1 → R2`**:
   - Xin challenge `purpose: "refresh"`:
     ```powershell
     curl.exe -s --cacert infra/public/ca.crt -X POST https://localhost:8443/v1/auth/challenge `
       -H "Content-Type: application/json" -d '{"purpose":"refresh"}'
     ```
   - Ký `proof` theo `"whisperchat/auth-proof/v1"` với `purpose: "refresh"`, rồi gọi:
     ```powershell
     curl.exe -i --cacert infra/public/ca.crt -X POST https://localhost:8443/v1/auth/refresh `
       -H "Content-Type: application/json" `
       -d '{"refreshToken":"<R1>","proof":{"challengeId":"<CH1_ID>","signature":"<SIG1>"}}'
     ```
     Nhận **`200`** gồm `A2` và `R2` mới.
3. **Tấn công dùng lại `R1` cũ** (xin challenge mới `CH2`, ký `SIG2`, gửi lại đúng `<R1>`):
   ```powershell
   curl.exe -i --cacert infra/public/ca.crt -X POST https://localhost:8443/v1/auth/refresh `
     -H "Content-Type: application/json" `
     -d '{"refreshToken":"<R1>","proof":{"challengeId":"<CH2_ID>","signature":"<SIG2>"}}'
   ```
   Nhận **`401 UNAUTHORIZED`**. Socket của S1 bị ngắt ngay với sự kiện `session.revoked (reason: "refresh_reuse")`.
4. **Kiểm chứng hậu quả bằng `curl`**:
   - Gọi `GET /v1/me` với `Bearer <A1>` và `Bearer <A2>` → cả hai đều trả **`401`**:
     ```powershell
     curl.exe -i --cacert infra/public/ca.crt https://localhost:8443/v1/me -H "Authorization: Bearer <A2>"
     ```
   - Thử dùng `<R2>` để refresh tiếp → trả **`401`** (cả family đã bị thu hồi).
   - Gọi `GET /v1/me` với `Bearer <A2_s2>` (phiên S2 độc lập) → vẫn trả **`200`** (không thu hồi nhầm phiên khác).
5. **Soi bằng chứng trong PostgreSQL**:
   ```powershell
   docker compose exec db psql -U whisperchat -d whisperchat `
     -c 'SELECT id, active, "revokeReason", "revokedAt" FROM "Session";'
   docker compose exec db psql -U whisperchat -d whisperchat `
     -c 'SELECT action, outcome, "actorSessionId", metadata, "createdAt" FROM "AuditEvent" ORDER BY "createdAt" DESC LIMIT 5;'
   ```
   Chỉ ra phiên S1 có `active = false`, `revokeReason = 'refresh_reuse'` và bảng `AuditEvent` ghi `auth.refresh_reuse` / `DENIED`.
6. Trong lúc chưa xong script `e-refresh-reuse/run.js`, có thể chạy thêm kiểm thử tự động chứng minh cả race condition song song lẫn ngắt socket:
   ```powershell
   cd server
   npx vitest run test/auth-flow.test.ts test/socket-auth.test.ts
   ```

---

## 5. Bộ câu hỏi giảng viên có thể hỏi & gợi ý trả lời

1. **Vì sao dùng Argon2id mà không dùng SHA-256, MD5 hay bcrypt?**
   - SHA-256/MD5 quá nhanh nên kẻ tấn công dùng GPU có thể thử hàng tỷ mật khẩu mỗi giây.
   - Argon2id là hàm băm mật khẩu tốn bộ nhớ (nhóm cấu hình `64 MiB`, `3` vòng lặp, `1` luồng, salt `16 byte` ngẫu nhiên) nên GPU/ASIC rất khó chạy song song; lại kết hợp chống side-channel và chống đánh đổi bộ nhớ-thời gian, đúng khuyến nghị OWASP.
   - So với bcrypt, Argon2id không cắt ngắn mật khẩu ở 72 byte (nhóm hỗ trợ đầy đủ 12–128 ký tự Unicode). Nhóm cũng đặt giới hạn body 16 KiB và rate limit trước bước Argon2id, cộng thêm `verifyDummy` khi email không tồn tại để tránh timing attack.

2. **Access token JWT bị lộ thì sao?**
   - Thứ nhất, thời hạn sống ngắn (**15 phút**).
   - Thứ hai, nhóm **không chỉ tin chữ ký JWT**: mỗi request API và mỗi lần kết nối Socket.IO đều qua `SessionAccessTokenVerifier` kiểm tra trực tiếp trong PostgreSQL xem `Session.active`, `Device.status = 'APPROVED'` và `User` chưa bị khóa. Nên chỉ cần người dùng đăng xuất hoặc thu hồi phiên là token bị lộ vô hiệu ngay lập tức và socket bị ngắt.

3. **Refresh reuse detection hoạt động thế nào?**
   - Mỗi refresh token chỉ có giá trị **1 lần duy nhất** (strict rotation). DB chỉ lưu `selector` và `SHA-256(secret)` (không lưu token gốc).
   - Khi xoay vòng trong transaction `SELECT ... FOR UPDATE`, token cũ được đánh dấu `usedAt` (nhưng vẫn giữ lại trong DB đến hết vòng đời family 30 ngày) và sinh token con cùng `familyId`.
   - Nếu một token đã có `usedAt` bị gửi lại — nghĩa là token đã bị sao chép hoặc đánh cắp — server lập tức thu hồi toàn bộ token trong `familyId`, vô hiệu hóa `Session`, ghi `AuditEvent` (`auth.refresh_reuse`) và ngắt socket của phiên đó. Các phiên khác (S2) không bị ảnh hưởng.

4. **Sao không khóa cứng tài khoản sau 5 lần đăng nhập sai?**
   - Nếu khóa vĩnh viễn sau 5 lần sai, kẻ xấu chỉ cần biết email là có thể cố tình gõ sai để khóa tài khoản của nạn nhân (tấn công DoS).
   - Nhóm thay bằng token bucket theo cả IP (`10/10phút`) và `HMAC(email)` (`5/15phút`) lưu trên PostgreSQL, kết hợp độ trễ lũy tiến `1 → 2 → 4 → 8 → 16 → 30 giây` (tự hồi phục sau cửa sổ hoặc khi đăng nhập đúng). Như vậy vừa chặn brute-force, vừa không khóa chết người dùng thật.

5. **Sinh trắc học (Biometric) có lưu dữ liệu vân tay trong app không?**
   - Không. Ứng dụng không bao giờ đọc hay lưu ảnh/mẫu vân tay. Hệ điều hành Android (`BiometricPrompt`) tự xác thực trong vùng bảo mật phần cứng và chỉ mở khóa key trong Android Keystore khi xác thực thành công; nếu người dùng thay đổi vân tay trên máy thì khóa Keystore gắn `requireAuthentication` sẽ bị vô hiệu hóa, buộc đăng nhập lại.

6. **Tại sao khi đăng nhập và refresh lại phải xin `challenge` rồi ký `proof` bằng Ed25519?**
   - Để ràng buộc phiên với **đúng thiết bị đang giữ khóa riêng Ed25519** (proof-of-possession).
   - Challenge 32 byte ngẫu nhiên có hạn 60 giây và chỉ tiêu thụ được đúng 1 lần; dữ liệu ký gắn cố định domain `"whisperchat/auth-proof/v1"`, `challengeId`, `challenge`, `purpose` và `deviceId`. Nhờ đó chống phát lại gói tin (replay) và kể cả kẻ tấn công trộm được chuỗi `refreshToken` cũng không dùng được trên máy khác nếu không có khóa riêng Ed25519 trong Keystore.

7. **Tại sao chọn `ES256` cho JWT thay vì `HS256`, và chống tấn công sửa header `alg` thế nào?**
   - `ES256` dùng khóa bất đối xứng P-256 (khóa ký tách biệt với khóa kiểm tra, dễ mở rộng xác minh mà không lộ bí mật ký).
   - Trong `server/src/auth/jwt.ts`, hàm `jwtVerify` khóa cứng `algorithms: ['ES256']` và kiểm `header.alg === 'ES256'` cộng với kiểm `kid` phải nằm trong allowlist `verifyKeys`, nên token giả mạo `alg: "HS256"` hay `alg: "none"` đều bị từ chối.

8. **Vì sao lưu `RateBucket` trong PostgreSQL và phải băm khóa bằng HMAC-SHA256?**
   - Lưu trong RAM thì restart server là mất sạch bộ đếm, kẻ tấn công có thể reset giới hạn. Lưu trong PostgreSQL với `SELECT ... FOR UPDATE` vừa bền vững qua restart, vừa chống race condition.
   - Băm khóa bằng `HMAC-SHA256` giúp bảng `RateBucket` không lưu địa chỉ IP hay email dạng rõ (tránh lộ PII nếu bản sao lưu DB bị đọc).

9. **Kẻ xấu có đúng mật khẩu của nạn nhân rồi đăng nhập trên điện thoại khác thì chuyện gì xảy ra?**
   - Server kiểm tra `deviceId` chưa được duyệt nên chỉ tạo bản ghi `Device` trạng thái `PENDING` và trả `202` (**không cấp access token hay refresh token**). Máy lạ không gọi được API chat hay mở Socket.IO cho tới khi thiết bị cũ của nạn nhân chủ động duyệt. Hơn nữa, theo kiến trúc E2EE, thiết bị mới được duyệt cũng không nhận lại lịch sử tin nhắn cũ.

10. **Khi người dùng bấm Logout, những gì bị xóa và tại sao vẫn giữ khóa thiết bị?**
    - App gọi `POST /v1/auth/logout` (hết hạn 5 giây, best-effort) để server thu hồi session và ngắt socket; ở cục bộ xóa `refreshToken` (`wc.rt.*`), xóa `wc.current`, xóa access token khỏi RAM và gọi `clearL2SessionProvider()`.
    - Cặp khóa thiết bị (`wc.dev.*`) và `wc.root.*` được giữ lại trong SecureStore theo thiết kế để nếu chủ máy đăng nhập lại trên chính thiết bị đó thì không phải duyệt lại thiết bị và vẫn giải mã được lịch sử đã cấp cho máy đó. Khi đăng nhập bằng tài khoản khác, các khe lưu đều phân tách theo `userId` nên không bị dùng chéo khóa.

11. **Giới hạn đã biết cần chủ động nêu (không hứa quá mức):**
    - Nếu người dùng làm mất **toàn bộ** thiết bị đã duyệt thì chưa có cơ chế khôi phục khóa tự động trong đồ án này (chỉ đăng ký tài khoản mới hoặc thu hồi thiết bị cũ).
    - Không cam kết chống kẻ tấn công đã có quyền root đọc bộ nhớ RAM khi ứng dụng đang mở khóa.
    - `SessionSocketRegistry` quản lý kết nối trên 1 instance gateway; khi mở rộng nhiều instance thực tế cần thêm pub/sub broker để phát lệnh thu hồi.

---

## 6. CÒN LẠI — Hải phải làm

| # | Hạng mục (mã demo/cơ chế) | Hiện trạng | Hướng triển khai & gợi ý file |
|---|---|---|---|
| 1 | **Duyệt thiết bị mới bằng thiết bị cũ** (F8, H5) | `POST /v1/auth/login` đã tạo device `PENDING` + trả `202`; màn `Login.js` đã hiện thông báo chờ duyệt | Thêm API server `POST /v1/devices/:id/approve` (kiểm chữ ký từ thiết bị cũ đang `APPROVED` + recent reauth + giới hạn tối đa **3 thiết bị `APPROVED`/user** bằng khóa dòng `User` + tăng `deviceRosterVersion` + ghi `AuditEvent`). Bổ sung `POST /v1/devices/enroll` nếu cần. Gợi ý file: `server/src/devices/routes.ts`, `server/src/devices/service.ts`, `src/api/devicesApi.js`, màn `src/screens/Devices.js`. |
| 2 | **Danh sách & thu hồi thiết bị / phiên + ngắt socket** (F8, H5) | `SessionSocketRegistry.disconnectSession` và `AuthStore.revokeSession` đã có sẵn | Thêm API `GET /v1/devices`, `DELETE /v1/devices/:id` (thu hồi device → vô hiệu toàn bộ session của device + tăng `deviceRosterVersion` + gọi `disconnectSession` cho từng session + phát inbox event), `GET /v1/sessions`, `DELETE /v1/sessions/:sid` (thu hồi phiên + ngắt socket ≤1s; cân nhắc thêm sweep định kỳ ≤5s). Tạo màn `src/screens/Devices.js`, nối vào `src/screens/Settings.js` / `Account.js` và đăng ký vào `MainStack` trong `src/App.js`. |
| 3 | **Reauth (`POST /v1/auth/reauth`)** (nền cho H5, H8) | `AUTH_PURPOSES` trong `server/src/auth/signing.ts` đã có sẵn `'reauth'`, nhưng chưa có endpoint & cột/trạng thái kiểm hạn ≤5 phút | Thêm `POST /v1/auth/reauth` trong `server/src/auth/routes.ts` & `service.ts` (yêu cầu mật khẩu + `proof` với `purpose: 'reauth'`, áp login limiter, không mở `sid` mới, lưu mốc `reauthenticatedAt` gắn với `Session`). Dùng chung kiểm tra recent reauth (≤5 phút) cho đổi mật khẩu, xóa tài khoản và duyệt thiết bị. |
| 4 | **Khóa sinh trắc học** (S7, H6) | Thư viện `expo-local-authentication` đã cài trong `package.json` | Tạo `src/platform/security/biometricGate.js` và `src/screens/LockScreen.js`. Kích hoạt khi mở app (cold start) hoặc quay lại từ nền `>30 giây` (`AppState`), ẩn/xóa nội dung nhạy cảm ngay khi vào nền. Bấm Hủy hoặc không có sinh trắc phải **fail-closed** (không cho vào). Lưu khóa bảo vệ trong `expo-secure-store` với `requireAuthentication: true` để khi đổi vân tay trên máy thì khóa vô hiệu và buộc đăng nhập lại. |
| 5 | **Chứng minh Android Keystore & Demo g** (S6, H7) | `secureStorage.js` đã dùng `expo-secure-store` (Keystore-backed), nhưng chưa có script kiểm chứng at-rest và chưa chạy `adb` thật | Hoàn thiện `security-demo/g-at-rest/run.js`: dùng `adb shell` / `adb pull` kiểm tra `/data/data/com.whisperchat.app` (AsyncStorage, files, cache), grep chứng minh không có plaintext mật khẩu/refresh token/private key, kiểm `adb backup` bị từ chối; ghi nhận kiểm tra hardware-backed (TEE/StrongBox) vào báo cáo. |
| 6 | **Tắt sao lưu Android (`allowBackup=false`)** (A2, H7) | `app.config.js` mới có `withGradleArch` và `withNetworkSecurity`, chưa cấu hình `allowBackup` | Tạo Expo config plugin `plugins/withDisableBackup.js` đặt `android:allowBackup="false"`, kèm `dataExtractionRules` và `fullBackupContent` loại trừ toàn bộ; đăng ký trong `app.config.js`, kiểm tra `AndroidManifest.xml` sau prebuild và chứng minh trong H7. |
| 7 | **Hoàn thiện script Demo a & Demo e** (H3, H4) | `security-demo/a-bruteforce/run.js` và `security-demo/e-refresh-reuse/run.js` mới là khung skeleton (`notImplemented`) | Thay `notImplemented(...)` bằng luồng gọi HTTP + Socket.IO thật tới gateway (ký `deviceBundle` & `proof` đúng định dạng `"whisperchat/device-bundle/v1"` và `"whisperchat/auth-proof/v1"`), trả `{ pass, checks }` đúng chuẩn `security-demo/lib/guard.js`. |
| 8 | **Hồ sơ, Avatar, Đổi mật khẩu & Xóa tài khoản** (F1, H8) | Server mới có `GET /v1/me`; `Profile.js` mới chỉ hiển thị read-only (`About` gắn cứng `"Available"`, avatar chỉ là chữ cái đầu); `Account.js` đã có Logout thật nhưng nút `"Delete my account"` đang hiện `"Chưa hỗ trợ"` | **Server (`server/src/users/`)**: thêm `PATCH /v1/me` (chỉ cho sửa `displayName`, `about` — cấm sửa `globalRole`), upload/tải avatar qua gateway (giới hạn kích thước/MIME, chỉ bạn bè/chung chat được tải), `POST /v1/me/password` (cần recent reauth, băm Argon2id mới, thu hồi các phiên khác), `DELETE /v1/me` (cần recent reauth, kiểm không còn làm owner nhóm chưa chuyển/giải tán, thu hồi hết phiên/thiết bị, ẩn danh hóa tài khoản).<br>**App**: cập nhật `src/screens/Profile.js` (chỉnh tên/about, đổi avatar) và `src/screens/Account.js` (thêm Đổi mật khẩu + nối nút Xóa tài khoản thay cho `"Chưa hỗ trợ"`). |
| 9 | **Audit log UI** (COULD — nếu còn thời gian) | Server đã ghi `AuditEvent` + lọc trường nhạy cảm qua `sanitizeAuditMetadata` | Bổ sung màn hình xem lịch sử đăng nhập/thiết bị cho người dùng (nếu kịp sau khi hoàn thành toàn bộ các mục MUST 1–8 ở trên). |
| 10 | **Dọn 2 điểm nhỏ trong bộ test** | `server/test/fixtures/auth-signing.vector.json` đã có, nhưng `tests/client/auth-signing.test.js` (dòng 91) vẫn để `it.todo(...)`; `server/package.json` (`test:pg`) chưa liệt kê `test/auth-store.pg.test.ts` | Hoàn thiện test đọc trực tiếp `auth-signing.vector.json` trong `tests/client/auth-signing.test.js` để khóa chéo byte-for-byte server↔app, và thêm `test/auth-store.pg.test.ts` vào script `test:pg`. |

---

## 7. Lưu ý (những phần chưa chạy trên thiết bị thật)

- **Chưa chạy thử trên điện thoại Android thật hoặc Android Emulator**: toàn bộ 4 bộ test client (`tests/client/auth-*.test.js`) hiện chạy trên Jest với `fetch` giả lập (`tests/client/auth-gateway.js`) và `expo-secure-store` giả lập trên RAM.
- **Chưa kiểm chứng thực tế `expo-secure-store` ↔ Android Keystore** trên máy thật (bao gồm kiểm tra TEE/StrongBox và hành vi sau khi khởi động lại máy).
- **Chưa chạy tích hợp đầu-cuối App thật ↔ Caddy TLS (SPKI pinning) ↔ Gateway thật ↔ PostgreSQL**: hiện phía server và phía client mới được kiểm chứng độc lập trên môi trường test của từng bên.
- **Chưa kiểm chứng chuyển màn hình thực tế (`AuthStack` ↔ `MainStack`)** trên thiết bị sau đăng ký, đăng nhập, `202 pending`, đăng xuất và khởi động lại app.
- **Lưu ý nhỏ khi nối với Lát 2**: `authorizedRequest` trong `src/platform/security/authSession.js` tự động `401 → refresh → thử lại 1 lần`, còn tầng chat Lát 2 gọi `getAccessToken()` (chỉ tự refresh khi access token sắp hết hạn trong vòng 30 giây, chưa tự thử lại nếu server thu hồi/trả `401` bất ngờ giữa chừng). Khi test chung toàn app cần kiểm tra kỹ kịch bản token hết hạn hoặc bị thu hồi khi đang mở màn hình chat.
- Toàn bộ phần còn lại ở mục 6 (biometric lock, duyệt/thu hồi thiết bị trên 2 máy thật, `allowBackup=false`, `adb` dump H7, đổi mật khẩu/xóa tài khoản/avatar) **chưa có code và chưa chạy thử**.
