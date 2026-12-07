# Bàn giao Lát 3 (Truy cập & Bảo vệ thiết bị) — Quân

Người làm giúp: suThyy — ngày 29/11/2026

> Tài liệu này bàn giao phần đã làm giúp của Lát 3 — **Đợt 1** (bạn bè, chặn, chat 1-1, nhóm chat, phân quyền server RBAC & chống IDOR) và **Đợt 2** (rate limit Lát 3, presence Online/Offline, màn hình & API Admin, push notification generic `"Có tin nhắn mới"`, Caddy TLS 1.2/1.3 + HSTS, `FLAG_SECURE` toàn app, hardening manifest + checklist, script Demo b tự động, smoke test stack thật) — để Quân nắm rõ cơ chế, tự chạy kiểm thử, tự demo Q1–Q6/Q8/Q9, trả lời câu hỏi giảng viên và tiếp tục hoàn thiện các phần còn lại.

---

## 1. Bảng phần đã làm giúp (Ưu tiên 1)

| Hạng mục | Task gốc | Cơ chế / Chức năng | File chính | Lệnh test |
|---|---|---|---|---|
| **Chính sách quyền & HTTP plumbing** | T-15 (phần quyền) | S8 RBAC & Access Control (quy ước 404/403, Bearer auth, kiểm tra body đóng, chuẩn hóa UUID, ma trận vai trò thuần) | `server/src/policy/index.ts`, `server/src/policy/http.ts` | `cd server && npx vitest run test/policy-authz.test.ts` |
| **Tìm kiếm, bạn bè & chặn (Server)** | T-10 (phần friends) | F2 Tìm kiếm theo prefix ≥3 ký tự không lộ email; lời mời kết bạn; hủy bạn; chặn/bỏ chặn; 2 route danh sách v1.3.0 (`GET /friend-requests`, `GET /blocks`) | `server/src/friends/routes.ts`, `server/src/friends/service.ts` | `cd server && npx vitest run test/friends-flow.test.ts` |
| **Chat 1-1, Roster & ChatDirectory (Server)** | T-10, T-15 | Tạo chat 1-1 (chỉ bạn `accepted`, cặp duy nhất), danh sách chat, `GET /chats/:id/roster` khớp E2EE Lát 2 (`rosterRevision`, `rosterHash`), `ChatDirectory` (chặn gửi/đọc chat 1-1 khi có block), persistence InMemory + PostgreSQL | `server/src/chats/index.ts`, `server/src/chats/routes.ts`, `server/src/chats/service.ts`, `server/src/chats/store.ts`, `server/src/chats/prisma-store.ts`, `server/src/chats/memory-store.ts`, `server/src/chats/dto.ts` | `cd server && npx vitest run test/chats-direct-roster.test.ts test/chats-contract.test.ts` |
| **Nhóm chat & vai trò (Server)** | T-10, T-15 | Nhóm ≤10 thành viên, vai trò `owner`/`admin`/`member`, mời bạn `accepted` + chấp nhận/từ chối, kick, đổi tên, đổi vai trò, rời nhóm, `transfer-owner`, `dissolve` (cần reauth), 2 route danh sách v1.3.0 (`GET /groups/:id/members`, `GET /group-invites`) | `server/src/groups/routes.ts`, `server/src/groups/service.ts` | `cd server && npx vitest run test/group-lifecycle.test.ts test/group-permissions.test.ts` |
| **Integration test PostgreSQL thật** | T-10, T-15 | Kiểm chứng raw SQL, khóa dòng (`FOR UPDATE` / `FOR SHARE` / advisory lock), đua tranh 10 thành viên, bàn giao roster sang luồng gửi tin Lát 2 | `server/test/access-store.pg.test.ts` (đã thêm vào `test:pg` trong `server/package.json`) | `cd server && npm run test:pg` (cần `TEST_DATABASE_URL`) |
| **API client & Màn hình App (F2 + Nhóm)** | T-11 (phần friends/groups) | Gọi REST kèm Bearer token, bỏ Firebase ở màn xã hội; màn tìm user, màn bạn bè/lời mời/chặn, màn tạo nhóm, màn thông tin chat hiện thành viên + nút theo `myRole` | `src/api/friendsApi.js`, `src/api/groupsApi.js`, `src/screens/Users.js`, `src/screens/Friends.js`, `src/screens/Group.js`, `src/screens/ChatInfo.js` | `npx jest --runInBand tests/client/friends` |

> **Đấu nối vào file dùng chung (cập nhật sau Đợt 2):**
> - `server/src/app.ts` đã gọi `registerAccessSlice(...)` (truyền đủ `auth.reauth` và `auth.limiter`, mở hoàn chỉnh `transfer-owner` & `dissolve`), `registerPresence(...)`, `registerAdmin(...)`, cấu hình Socket.IO `pingInterval: 10_000` / `pingTimeout: 10_000` và khởi chạy `OutboxWorker` gửi push generic qua `createPushOutboxHandlers`.
> - `src/App.js` đã gọi `usePreventScreenCapture()`, khai báo đủ các màn `Friends`, `Devices`, `Admin` trong `MainStack`, truyền `peerUserId` cho `ChatHeader`, và `src/screens/Settings.js` đã gắn lối vào **Admin** (chỉ hiện khi `user?.globalRole === 'admin'`).

---

## Đợt 2 — đã làm giúp thêm (29/11/2026)

| Việc | Cơ chế / Demo | File chính | Lệnh test / demo |
|---|---|---|---|
| **Rate limit toàn bộ route Lát 3** | **S9**: áp `RateLimiter` (PostgreSQL `RateBucket` + `HMAC-SHA256`, trả `429` + `Retry-After`) cho đủ route `/users`, `/friends`, `/friend-requests`, `/blocks`, `/chats`, `/groups`, `/presence`, `/devices/:id/push-token`, `/admin/*` | `server/src/rate-limit/limiter.ts`<br>`server/src/policy/http.ts`<br>`server/src/{friends,chats,groups,presence,admin,devices}/service.ts`<br>`server/src/app.ts` | `cd server && npx vitest run test/p2-ratelimit-l3.test.ts` |
| **Presence Online/Offline** | **F6 / Q2**: theo dõi socket theo user, `pingInterval: 10s` / `pingTimeout: 10s` + grace period `10s`; `GET /v1/presence?userIds=...` (≤10 UUID, lọc quyền từng target chỉ trả bạn `accepted` hoặc người chung chat active); phát `presence.changed` tới peers hợp lệ; hiển thị Online/Offline trên `ChatHeader` & `Friends` | `server/src/presence/index.ts`, `routes.ts`, `service.ts`<br>`server/src/app.ts`<br>`src/api/presenceApi.js`, `src/realtime/presenceStore.js`, `src/realtime/socketClient.js`<br>`src/components/ChatHeader.js`, `src/screens/Friends.js` | `cd server && npx vitest run test/p2-presence.test.ts`<br>`npx jest --runInBand tests/client/p2-devices-presence.test.js` |
| **Admin Audit & Khóa User** | **S8 / Q6**: `GET /v1/admin/audit` (phân trang cursor, kiểm `User.globalRole === 'ADMIN'` trong DB, user thường → `403`), `POST /v1/admin/users/:userId/disable` (cần `reauthToken` ≤5 phút + lý do 3–300 ký tự, cấm tự khóa sole admin, thu hồi hết phiên & ngắt socket ngay); script cấp quyền `make-admin.mjs`; màn `Admin.js` + mục `Admin` trên `Settings.js` (đọc `globalRole` từ `GET /v1/me` theo contract `1.4.0`) | `server/src/admin/index.ts`, `routes.ts`, `service.ts`<br>`server/scripts/make-admin.mjs`<br>`src/api/adminApi.js`, `src/screens/Admin.js`, `src/screens/Settings.js`, `src/App.js` | `cd server && npx vitest run test/p2-admin.test.ts`<br>`npx jest --runInBand tests/client/p2-admin-push.test.js` |
| **Push Notification generic (`"Có tin nhắn mới"`)** | **F6 / Q3 (phần code server + app)**: `PUT/DELETE /v1/devices/:deviceId/push-token` (chỉ thiết bị `APPROVED` của chính mình); `OutboxWorker` gửi qua `expo-server-sdk` đúng payload chung `"Có tin nhắn mới"` (`data: { kind: "sync" }`, không lộ nội dung/người gửi/chatId); app tự đăng ký/gỡ Expo push token khi đăng nhập/đăng xuất; `app.config.js` gắn `googleServicesFile` có điều kiện *(chạy thật cần `google-services.json` + service account FCM + `eas credentials`)* | `server/src/push/index.ts`, `sender.ts`, `store.ts`<br>`server/src/devices/routes.ts`, `service.ts`<br>`server/src/app.ts`<br>`src/services/notificationService.js`, `src/platform/security/authSession.js`, `app.config.js` | `cd server && npx vitest run test/p2-push.test.ts`<br>`npx jest --runInBand tests/client/p2-admin-push.test.js` |
| **Caddy chỉ TLS 1.2/1.3 + HSTS** | **S3 / Q8**: khóa `protocols tls1.2 tls1.3`, header `Strict-Transport-Security "max-age=31536000"`, `X-Content-Type-Options nosniff`, `Referrer-Policy no-referrer`, gỡ `-Server`, `auto_https off`, không mở cổng HTTP | `infra/Caddyfile` | Xem lệnh `curl` mục Q8 bên dưới & kết quả chạy thật tại `docs/plan/p2-stack-smoke.md` |
| **`FLAG_SECURE` toàn app** | **A2 / Q9**: gọi `usePreventScreenCapture()` (từ `expo-screen-capture`) ở gốc `src/App.js` chặn chụp/quay màn hình toàn ứng dụng, kết hợp `PrivacyCover` che màn hình khi vào nền | `src/App.js` | Kiểm tra trên máy Android thật (chụp màn hình / mở Recent Apps) |
| **Hardening Manifest & Checklist** | **A2 / Q11 (phần cấu hình & tài liệu)**: Expo plugin đặt `allowBackup="false"`, sinh `data_extraction_rules.xml` & `backup_rules.xml` loại trừ toàn bộ, `usesCleartextTraffic="false"`, `exported="false"` cho component ngoài launcher, `android.enableMinifyInReleaseBuilds=true`; tài liệu checklist quyền & lệnh kiểm chứng release | `plugins/withAndroidHardening.js`<br>`app.config.js`<br>`docs/security/manifest-checklist.md` | Đối chiếu sau prebuild & build release theo `docs/security/manifest-checklist.md` mục 5.3 |
| **Demo b — IDOR & RBAC tự động** | **S8 / Q4**: script hoàn chỉnh cả `--self-test` (in-process) và `--demo-only` (chạy gateway HTTPS qua guard, tự redact report), kiểm 404 đồng nhất, không lộ ciphertext/tệp, RBAC nhóm và `/v1/admin/audit` → `403` | `security-demo/b-idor/run.js`, `self-test.mjs`, `README.md` | `node security-demo/b-idor/run.js --self-test` |
| **Smoke test stack thật** | Dựng Docker Compose (`db` + `gateway` + `proxy`), chạy migration, xác minh TLS 1.2/1.3 + từ chối TLS 1.1 + HSTS + chặn HTTP + đăng ký/đăng nhập/`GET /v1/me` thật qua HTTPS | `docs/plan/p2-stack-smoke.md`<br>`scripts/smoke-auth.mjs` | `$env:NODE_EXTRA_CA_CERTS="infra/public/ca.crt"; node server/node_modules/tsx/dist/cli.mjs scripts/smoke-auth.mjs --base-url=https://localhost:8443/v1` |

### Giải thích nhanh cơ chế mới & cách demo (Q2, Q3, Q4, Q6, Q8, Q9)

- **Rate limit cho toàn bộ route Lát 3 (S9)**: mọi service Lát 3 đều tiêu thụ token bucket trên PostgreSQL (`RateBucket`, khóa băm `HMAC-SHA256`), ví dụ `GET /users` (`20/phút/uid` + `60/phút/IP`), `POST /friend-requests` (`10/giờ/uid` + `3/ngày/cặp`), `PUT/DELETE /blocks` (`10/phút/uid`), `POST /chats/direct` (`10/phút/uid`), `POST /groups` (`5/giờ/uid`), `POST /groups/:id/invites` (`20/giờ/chat`), `GET /presence` (`30/phút/device`), `PUT/DELETE /push-token` (`10/giờ/device`), `GET /admin/audit` (`30/phút/admin`), `POST /admin/users/:id/disable` (`5/phút/admin`). Vượt ngưỡng trả `429 RATE_LIMITED` + header `Retry-After`.
- **Demo Q2 (Presence Online/Offline, F6)**:
  - *Cơ chế*: Socket.IO cấu hình `pingInterval: 10_000`, `pingTimeout: 10_000` (phát hiện rớt mạng ≤20s) cộng `PRESENCE_GRACE_MS = 10_000` (tổng ≤30s tránh nhấp nháy khi chuyển mạng). `PresenceService` chỉ trả và phát `presence.changed` cho bạn bè `accepted` hoặc thành viên chung chat active — người lạ hỏi `GET /v1/presence` sẽ bị lọc bỏ. Phía app, `presenceStore.js` nhận `presence.changed` + gọi `GET /v1/presence` (tự tách batch ≤10 UUID) để hiển thị chấm xanh/xám `Online`/`Offline` trên `ChatHeader` và `Friends`.
  - *Cách demo*: mở chat 1-1 An–Bình trên 2 máy (hoặc màn `Friends`) thấy Bình **Online** → bật chế độ máy bay trên máy Bình → trong vòng `≤ 30s` máy An chuyển sang **Offline**; tắt chế độ máy bay → quay lại **Online**.
- **Demo Q3 (Push Notification generic `"Có tin nhắn mới"`, F6)**:
  - *Cơ chế*: khi đăng nhập/khôi phục phiên, `authSession.js` gọi `registerDevicePushToken` (`src/services/notificationService.js`) lấy Expo push token và gửi `PUT /v1/devices/:deviceId/push-token` (gỡ bằng `DELETE` lúc đăng xuất). Khi có tin nhắn mới hoặc lệnh thu hồi, `OutboxWorker` chạy `createPushOutboxHandlers` → `buildGenericPushMessages` dựng payload cố định `{ title: "WhisperChat", body: "Có tin nhắn mới", data: { kind: "sync" } }` rồi gửi qua `ExpoPushSender` (`expo-server-sdk`). Không có nội dung tin nhắn, tên người gửi hay `chatId` trong push để màn hình khóa không lộ thông tin.
  - *Lưu ý chạy thật*: code server và app đã xong (có test tự động), nhưng để điện thoại thật nhận được push cần hoàn tất cấu hình FCM ở mục 6.1 (`google-services.json`, service account key FCM, `eas credentials` và đặt `EXPO_ACCESS_TOKEN` hoặc `EXPO_PUSH_ENABLED=true` khi chạy gateway).
- **Demo Q4 (Demo b — IDOR & RBAC, S8)**:
  - Chạy nhanh không cần Docker: `node security-demo/b-idor/run.js --self-test` (kiểm 404 đồng nhất giữa chat thật của An–Bình và ID giả, không lộ `envelope`/`ciphertext`/tệp `WCFILE1`, `member` đổi tên/kick bị `403`, thành viên bị kick đọc roster/messages nhận `404`, user thường gọi `/v1/admin/audit` nhận `403`).
  - Chạy vào gateway HTTPS thật qua guard:
    ```powershell
    $env:NODE_EXTRA_CA_CERTS = "infra/public/ca.crt"
    $env:WC_DEMO_TOKEN_C = "<ACCESS_JWT_CUA_CHI>"
    node security-demo/b-idor/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 `
      --chat-id=<CHAT_AB_UUID> --message-id=<MSG_UUID> --attachment-id=<ATT_UUID>
    ```
- **Demo Q6 (Màn hình Admin — Audit Log & Khóa User, S8)**:
  - *Cơ chế*: cấp vai trò admin từ phía hạ tầng bằng `node server/scripts/make-admin.mjs <email>` (trong container gateway hoặc terminal có `DATABASE_URL`). Server kiểm tra `User.globalRole === 'ADMIN'` trực tiếp trong DB ở cả `GET /v1/admin/audit` và `POST /v1/admin/users/:userId/disable` (không tin claim từ client). Khóa user bắt buộc có `reauthToken` ≤5 phút + lý do 3–300 ký tự, cấm tự khóa nếu là admin duy nhất (`403 SOLE_ADMIN`), đồng thời thu hồi toàn bộ `Session`/`RefreshToken` và ngắt mọi socket của user đó ngay lập tức. Trên app, `Settings.js` hiện mục **Admin** khi `user?.globalRole === 'admin'` (lấy từ `GET /v1/me` theo contract `1.4.0` — cần đảm bảo bản server chạy demo đã đồng bộ field `globalRole` của `1.4.0`); `Admin.js` xem nhật ký audit có phân trang `nextCursor` và form khóa user kèm bước nhập lại mật khẩu lấy `reauthToken`.
  - *Cách demo*: chạy `docker compose exec gateway node scripts/make-admin.mjs admin@demo.local` → đăng nhập tài khoản admin mở **Settings → Admin** xem danh sách sự kiện audit (chỉ có metadata, không có mật khẩu/token/plaintext) → nhập UUID của Chi + lý do → nhập lại mật khẩu xác nhận → máy Chi bị đăng xuất ngay lập tức; chứng minh thêm admin gọi đọc chat An–Bình vẫn nhận `404` và không giải mã được tin.
- **Demo Q8 (Caddy chỉ TLS 1.2/1.3 + HSTS, S3)**:
  - *Cơ chế*: `infra/Caddyfile` đặt `protocols tls1.2 tls1.3`, `Strict-Transport-Security "max-age=31536000"`, `X-Content-Type-Options nosniff`, `Referrer-Policy no-referrer`, `-Server`, `auto_https off`; chỉ publish cổng `8443`, không mở HTTP cổng 80.
  - *Cách demo (đã chạy thành công và ghi log tại `docs/plan/p2-stack-smoke.md`)*:
    ```powershell
    # 1. Thử TLS 1.1 -> bị từ chối handshake (exit code 35)
    curl.exe -sS --noproxy "*" --ssl-no-revoke --cacert infra/public/ca.crt `
      --resolve whisperchat.local:8443:127.0.0.1 --tlsv1.1 --tls-max 1.1 `
      https://whisperchat.local:8443/v1/health

    # 2. Soi header HSTS và các header bảo mật
    curl.exe -sS --noproxy "*" --ssl-no-revoke --cacert infra/public/ca.crt `
      --resolve whisperchat.local:8443:127.0.0.1 -I https://whisperchat.local:8443/v1/health

    # 3. Gửi HTTP thường -> 400 Bad Request ("Client sent an HTTP request to an HTTPS server")
    curl.exe -sS --noproxy "*" -i http://127.0.0.1:8443/v1/health
    ```
- **Demo Q9 (`FLAG_SECURE` toàn app, A2)**:
  - *Cơ chế*: `src/App.js` gọi hook `usePreventScreenCapture()` (`expo-screen-capture`) ngay tại root component `App`, đặt `FLAG_SECURE` cho toàn bộ ứng dụng, kết hợp `PrivacyCover` phủ màu tối ngay khi app rơi vào `inactive`/`background`.
  - *Cách demo trên máy Android thật*: mở đoạn chat có tin nhắn → bấm chụp màn hình hoặc quay màn hình hệ thống (Android chặn chụp hoặc ảnh ra màu đen) → bấm nút **Recent Apps** (cửa sổ xem trước của WhisperChat bị che).

---

## 2. Giải thích cơ chế để hiểu rõ và trả lời giảng viên

### 2.1 Ma trận phân quyền nhóm (`owner` / `admin` / `member`)

Tất cả luật kiểm tra vai trò nằm tập trung dưới dạng hàm thuần trong `server/src/policy/index.ts` và được gọi trong `server/src/groups/service.ts` sau khi đã khóa dòng chat trong transaction:

| Hành động | Route | `owner` | `admin` | `member` | Người ngoài nhóm | Ghi chú & mã lỗi |
|---|---|:---:|:---:|:---:|:---:|---|
| Xem danh sách thành viên & vai trò | `GET /v1/groups/:chatId/members` | Có | Có | Có | **404** | Trả thêm `myRole` của người gọi; gọi bằng ID chat 1-1 cũng trả `404` |
| Lấy roster khóa công khai | `GET /v1/chats/:chatId/roster` | Có | Có | Có | **404** | Chỉ trả thiết bị `APPROVED` của thành viên active |
| Đổi tên nhóm | `PATCH /v1/groups/:chatId` | Có | Có | **403** | **404** | `canRename`: không làm tăng `membershipRevision` |
| Mời bạn vào nhóm | `POST /v1/groups/:chatId/invites` | Có | Có | **403** | **404** | `canInvite`: chỉ mời được bạn `accepted` của **chính người mời**; tối đa 10 thành viên (`409 GROUP_FULL`); người được mời phải tự `accept` |
| Kick thành viên thường (`member`) | `DELETE /v1/groups/:chatId/members/:userId` | Có | Có | **403** | **404** | `canRemoveMember`: tăng `membershipRevision` +1 |
| Kick `admin` | `DELETE /v1/groups/:chatId/members/:userId` | Có | **403** | **403** | **404** | `admin` không được kick `admin` khác hay `owner` |
| Kick `owner` hoặc tự kick chính mình | `DELETE /v1/groups/:chatId/members/:userId` | **403** | **403** | **403** | **404** | Muốn tự rời phải dùng `/leave` |
| Nâng/hạ quyền (`admin` ↔ `member`) | `PATCH /v1/groups/:chatId/members/:userId/role` | Có | **403** | **403** | **404** | `canChangeRole`: không chấp nhận `role: "owner"` (`400`), không tác động lên ghế `owner`; đổi role tăng `membershipRevision` +1 |
| Rời nhóm | `POST /v1/groups/:chatId/leave` | **409** | Có | Có | **404** | `owner` bị chặn với `409 OWNER_MUST_TRANSFER` — phải chuyển quyền hoặc giải tán nhóm trước |
| Chuyển quyền chủ nhóm | `POST /v1/groups/:chatId/transfer-owner` | Có* | **403** | **403** | **404** | *Bắt buộc có `reauthToken` còn hạn (không có → `403 REAUTH_REQUIRED`). Nguyên tử trong 1 transaction: chủ cũ xuống `admin`, chủ mới lên `owner` |
| Giải tán nhóm | `DELETE /v1/groups/:chatId` | Có* | **403** | **403** | **404** | *Bắt buộc header `X-Reauth-Token` hợp lệ. Đặt `dissolvedAt`, hủy hết lời mời đang chờ, tăng `membershipRevision` +1 |

Ngoài vai trò trong nhóm, hệ thống còn có **vai trò toàn cục** (`anonymous`, `user`, `admin` hệ thống theo `docs/plan/02-final-plan.md` mục 3):
- `anonymous` chỉ gọi được auth/health, không chọn được role khi đăng ký.
- `user` chỉ thao tác trên tài nguyên của chính mình (`auth.userId` lấy từ JWT đã xác thực, không bao giờ tin ID gửi trong body).
- `admin` hệ thống (phần Quân làm thêm ở mục 6) chỉ xem audit metadata và khóa user, **không** được vượt membership/audience để tải ciphertext và không có khóa giải mã.

### 2.2 Vì sao phải kiểm quyền ở server chứ không chỉ ẩn nút trên app?

- Trên `src/screens/ChatInfo.js`, app ẩn nút **Xóa** / **Đặt quản trị** dựa vào `myRole` chỉ để trải nghiệm người dùng sạch sẽ.
- Kẻ tấn công hoàn toàn không cần bấm qua UI: họ có thể lấy Bearer JWT của tài khoản `member`, rồi dùng `curl`, Postman hoặc Burp Suite gửi thẳng request `DELETE /v1/groups/:chatId/members/:userId` hoặc `PATCH /v1/groups/:chatId`.
- Do đó **mọi route Lát 3** đều:
  1. Chạy hook `onRequest` trong `server/src/policy/http.ts` (`installAccessHttp`) để xác thực Bearer JWT trước khi đọc body và gán `AuthContext` (`userId`, `sessionId`, `deviceId`) vào `WeakMap` theo request.
  2. Kiểm tra body đóng (`exactBody` — từ chối mọi field lạ như `{ name: "ok", role: "owner" }`).
  3. Mở transaction PostgreSQL, khóa dòng theo thứ tự cố định (**lock order**: khóa cặp `pg_advisory_xact_lock` → dòng `Chat FOR UPDATE` → các dòng `User FOR SHARE` theo UUID tăng dần), rồi mới đọc lại vai trò hiện tại dưới khóa để quyết định cho phép hay từ chối. Nhờ vậy không bị race condition (ví dụ `admin` vừa bị hạ xuống `member` ở request khác sẽ không kịp kick ai).

### 2.3 IDOR là gì và vì sao trả `404` cho ID lạ / đối tượng của người khác?

- **IDOR (Insecure Direct Object Reference)** là lỗi khi kẻ tấn công (ví dụ Chi) đoán hoặc lấy được ID tài nguyên của người khác (`chatId`, `messageId`, `requestId`, `inviteId`, `attachmentId`) rồi thay trực tiếp vào URL để đọc hoặc sửa dữ liệu không thuộc quyền mình.
- Quy ước phản hồi trong `server/src/policy/index.ts`:
  - Trả **`404 NOT_FOUND`** cho cả 4 trường hợp: ID sai định dạng UUID (`pathUuid`), ID không tồn tại trong DB, chat đã giải tán, hoặc **người gọi không phải thành viên active / không phải người liên quan**. Payload lỗi `{ code, message, requestId }` của đối tượng người khác giống hệt đối tượng không tồn tại → **không tiết lộ ID đó có tồn tại hay không** (chống dò quét/enumeration).
  - Chỉ trả **`403 FORBIDDEN`** khi người gọi **vốn đã có quyền thấy đối tượng đó** (ví dụ đang là `member` hợp pháp trong nhóm nhưng gọi đổi tên/kick, hoặc là người gửi tự gọi `accept` lời mời kết bạn của chính mình), nên việc báo "không đủ quyền" không làm lộ thêm thông tin mới.

### 2.4 `membershipRevision`, `rosterRevision`, `rosterHash` và quan hệ với E2EE của Lát 2

Trong E2EE nhóm (`wc-e2ee-v1`), mỗi tin nhắn được mã hóa bằng một khóa nội dung ngẫu nhiên `CK` (AES-256-GCM), rồi `CK` được **bọc (wrap)** riêng cho từng thiết bị đã duyệt của tất cả thành viên đang active trong chat. Lát 3 giữ vai trò cung cấp "danh sách thiết bị đúng tại thời điểm hiện tại" (roster) cho Lát 2:

1. **`membershipRevision`** (lưu ở cột `Chat.membershipVersion`): bắt đầu từ `1`, tăng `+1` trong cùng transaction mỗi khi tập thành viên hoặc vai trò thay đổi (chấp nhận lời mời, bị kick, rời nhóm, đổi role, chuyển owner, giải tán). Đổi tên nhóm không ảnh hưởng tập người nhận nên không tăng.
2. **`rosterRevision`**: object `{ membershipVersion, deviceVersions: [{ userId, version }] }` (sắp xếp theo `userId` tăng dần), trong đó `version` lấy từ cột `User.deviceRosterVersion` (tăng khi user duyệt hoặc thu hồi thiết bị ở Lát 1). Nếu chỉ dùng mỗi `membershipVersion` thì khi một thành viên thu hồi điện thoại cũ, số thành viên nhóm không đổi nên sẽ không phát hiện ra — `deviceVersions` giải quyết đúng điểm này.
3. **`rosterHash`**: `b64url(SHA256(UTF8(JCS(publicRoster))))`, tính bằng đúng hàm `computeRosterHash` của Lát 2 (`server/src/crypto-verification/`) từ **một câu SQL duy nhất (1 MVCC snapshot)** trong `PrismaAccessStore.snapshotRoster`. Nhờ vậy `membershipRevision`, `rosterRevision`, danh sách `devices` và `rosterHash` luôn nhất quán với nhau.

**Chuyện gì xảy ra khi admin/owner kick Chi khỏi nhóm?**
1. Khi gọi `DELETE /v1/groups/:chatId/members/:chiId`, transaction khóa dòng `Chat FOR UPDATE` (cùng lock order với luồng gửi tin Lát 2), đặt `Membership.leftAt = now` cho Chi và tăng `Chat.membershipVersion` lên `+1`.
2. Nếu An đã chuẩn bị xong gói tin theo roster cũ (vẫn bọc khóa `CK` cho thiết bị của Chi) và gửi lên sau khi kick đã commit: `MessageService.send` (Lát 2) gọi `ChatDirectory.getRoster` → `checkExactRoster` thấy `rosterRevision`/`rosterHash` trong header đã cũ → trả **`409 ROSTER_CHANGED`**.
3. Máy An tự động gọi lại `GET /v1/chats/:chatId/roster` nhận roster mới (không còn thiết bị của Chi), sinh khóa `CK` mới, chỉ bọc cho các thành viên còn lại rồi gửi lại → thành công (`201`).
4. Từ sau lệnh kick, `ChatDirectory.isActiveMember(chatId, chiId)` trả `false`, nên Chi gọi gửi tin, tải lịch sử hay lấy roster đều nhận `404` — đồng thời tin mới cũng **không có key wrap cho Chi**.
5. *Giới hạn nói thẳng với giảng viên*: những tin nhắn **trước thời điểm kick** mà máy Chi đã tải và giải mã về máy trước đó thì server không thể xóa ngược khỏi máy Chi; chỉ đảm bảo Chi mất quyền tải từ server và không giải mã được bất kỳ tin mới nào.

### 2.5 Cơ chế chặn (`Block`) hoạt động thế nào?

Luật chặn được cài đặt thống nhất ở `server/src/friends/service.ts`, `server/src/chats/service.ts`, `server/src/groups/service.ts` và `isActiveMember` trong `server/src/chats/prisma-store.ts` / `memory-store.ts`:

- **Khi A gọi `PUT /v1/blocks/:B`**:
  - Chạy trong transaction có `lockPair(A, B)`: tạo bản ghi `Block(ownerId=A, targetId=B)` và **xóa ngay** mọi bản ghi `Friendship` giữa A và B (dù đang `accepted` hay `pending`). Không cho tự chặn chính mình (`400`).
  - Lệnh `PUT` và `DELETE` đều idempotent (`204`). Chỉ A mới gỡ được block của A (`DELETE /v1/blocks/:B`); B gọi `DELETE /v1/blocks/:A` không xóa được block mà A đã đặt. `GET /v1/blocks` chỉ trả danh sách người do chính mình chặn.
- **Ẩn trạng thái bị chặn**:
  - B tìm kiếm (`GET /v1/users?query=...`) sẽ **không thấy A** trong kết quả.
  - B gửi lời mời kết bạn cho A (`POST /v1/friend-requests`) nhận **`404`** giống hệt user không tồn tại (B không biết mình bị chặn). Ngược lại, chính A gửi lời mời cho B khi đang chặn B sẽ nhận `403 USER_BLOCKED` ("Unblock this user first").
- **Chặn tạo chat 1-1 và mời nhóm**:
  - `POST /v1/chats/direct`: nếu có block theo bất kỳ chiều nào → trả `403 NOT_FRIENDS`.
  - `POST /v1/groups/:id/invites`: nếu có block theo bất kỳ chiều nào → trả `403 NOT_FRIENDS`. Nếu lời mời nhóm đã gửi từ trước nhưng sau đó 1 trong 2 bên chặn nhau, lúc bấm `accept` server sẽ vô hiệu hóa lời mời (`409 INVITE_INVALID`).
- **Chặn trong chat 1-1 đã tồn tại từ trước (quan trọng khi trả lời Q1)**:
  - Trong `PrismaAccessStore.isActiveMember` và `InMemoryAccessStore.isActiveMember`, nếu `chat.type === 'DIRECT'` và tồn tại bản ghi `Block` giữa hai thành viên theo **bất kỳ chiều nào** (`A → B` hoặc `B → A`), hàm trả về **`false`**.
  - **Hành vi cụ thể**: khi có block, **cả hai phía** (người chặn lẫn người bị chặn) đều mất quyền truy cập chat 1-1 đó trên server — mọi yêu cầu gửi tin (`POST /v1/chats/:id/messages`), đọc lịch sử (`GET /v1/chats/:id/messages`), lấy 1 tin (`GET /v1/chats/:id/messages/:mid`) hoặc tải/upload tệp trên chat 1-1 đó đều bị server từ chối **`404`**.
  - Khi người chặn gọi `DELETE /v1/blocks/:B`, `isActiveMember` trở lại `true` và hai bên có thể tiếp tục dùng chat 1-1 đó.
  - **Nhóm chat chung** có cả A và B **không bị ảnh hưởng** bởi block 1-1 (`c."type" <> 'DIRECT'`).

### 2.6 Bốn route danh sách mới ở Contract `1.3.0`

Xem `contracts/CHANGELOG.md` mục `1.3.0` (29/11/2026). Bốn route này được bổ sung vì bản `1.2.0` chưa có đường lấy dữ liệu để màn `Friends` và `ChatInfo` hoạt động đủ:

| Route | Tham số & phản hồi | Quy tắc bảo mật | Nơi sử dụng trên App |
|---|---|---|---|
| `GET /v1/friend-requests` | `?direction=incoming\|outgoing` (mặc định `incoming`). Trả `{ items: FriendRequestEntry[] }` (gồm trường `FriendRequest` + `user: UserProfile` của bên còn lại). Tối đa 100, mới nhất trước. | Chỉ trả lời mời `pending` của chính người gọi; bỏ qua user đã disabled/deleted; **không trả email**. | `Friends.js` (mục Lời mời kết bạn & Lời mời đã gửi), `Users.js` (đánh dấu nút "Đã gửi") |
| `GET /v1/blocks` | Trả `{ items: UserProfile[] }` (tối đa 200). | Chỉ trả những người do chính người gọi đã chặn; không có API cho bên bị chặn kiểm tra. | `Friends.js` (mục Đã chặn + nút Bỏ chặn), `Users.js` (đánh dấu nút "Bỏ chặn") |
| `GET /v1/group-invites` | Trả `{ items: GroupInviteEntry[] }` (gồm trường `GroupInvite` + `chatName`, `inviterName`). Tối đa 100. | Chỉ trả lời mời `pending`, chưa hết hạn (`expiresAt > now`), thuộc nhóm chưa giải tán gửi tới người gọi. | `Friends.js` (mục Lời mời vào nhóm + Chấp nhận/Từ chối) |
| `GET /v1/groups/{chatId}/members` | Trả `{ chatId, myRole, members: [{ userId, displayName, role, joinedAt }] }`. | Chỉ thành viên active của group còn tồn tại; ID lạ, direct chat, người ngoài, người đã rời/bị kick, nhóm đã giải tán đều trả **`404`** giống nhau; **không trả email**. | `ChatInfo.js` (hiển thị thành viên, nhãn vai trò và bật/tắt nút theo `myRole`) |

---

## 3. Cách chạy kiểm thử

Mọi lệnh dưới đây chạy bằng PowerShell từ thư mục gốc repo `D:\ForIntern\WhisperChat-Ctere1`.

### 3.1 Test server (unit + integration in-memory + đối chiếu OpenAPI contract)

```powershell
cd server
npx vitest run test/friends-flow.test.ts test/chats-direct-roster.test.ts test/chats-contract.test.ts test/group-lifecycle.test.ts test/group-permissions.test.ts test/policy-authz.test.ts
```

Kiểm tra biên dịch TypeScript của server:

```powershell
cd server
npx tsc -p tsconfig.json --noEmit
```

### 3.2 Test PostgreSQL thật (`server/test/access-store.pg.test.ts`)

1. Khởi chạy container PostgreSQL 16 tạm bằng `tmpfs` (cổng `55434`, tự xóa khi dừng):

```powershell
docker run -d --rm --name wc-l3-pgtest -e POSTGRES_USER=wctest -e POSTGRES_PASSWORD=wctest-local-only -e POSTGRES_DB=whisperchat_test -p 127.0.0.1:55434:5432 --tmpfs /var/lib/postgresql/data:rw postgres:16-bookworm
```

2. Chạy migration Prisma và chạy test (tên database bắt buộc kết thúc bằng `_test` để qua guard an toàn trong `server/test/pg-fixtures.ts`):

```powershell
cd server
$env:DATABASE_URL="postgresql://wctest:wctest-local-only@127.0.0.1:55434/whisperchat_test"
$env:TEST_DATABASE_URL=$env:DATABASE_URL
npx prisma migrate deploy
npx vitest run test/access-store.pg.test.ts
```

Muốn chạy toàn bộ bộ test PostgreSQL của cả dự án (bao gồm messages, files và access):

```powershell
npm run test:pg
```

3. Dừng container sau khi test xong:

```powershell
docker stop wc-l3-pgtest
```

### 3.3 Test và lint phần App (Jest + ESLint)

```powershell
npx jest --runInBand tests/client/friends
```

Lệnh trên chạy cả 3 bộ test: `tests/client/friends-api.test.js`, `tests/client/friends-users.test.js`, `tests/client/friends-screens.test.js`.

Kiểm tra ESLint các file app của Lát 3:

```powershell
npx eslint src/api/friendsApi.js src/api/groupsApi.js src/screens/Users.js src/screens/Friends.js src/screens/Group.js src/screens/ChatInfo.js
```

---

## 4. Kịch bản demo phần đã làm giúp (Q1, Q5 và Q4 thủ công)

> Điều kiện trước khi demo trên app: gateway đang chạy với 3 tài khoản demo **An, Bình, Chi** (và **Dũng** nếu cần nhóm 4 người).

### 4.1 Demo Q1 — Tìm kiếm, kết bạn và chặn (F2)

1. **Tìm kiếm ≥3 ký tự, không lộ email**:
   - Trên máy **An**, từ danh sách chat mở màn **Users** (`Select User`).
   - Gõ `"Bi"` rồi bấm **Tìm** → app hiện `"Nhập ít nhất 3 ký tự để tìm kiếm."` (không gửi request).
   - Gõ `"Bin"` rồi bấm **Tìm** → hiện `"Binh Tran"`. Chỉ rõ trên giao diện và log/response rằng **không có email** (chỉ có `id`, `displayName`, `about`, `createdAt`).
2. **Chưa là bạn thì không tạo chat 1-1 được**:
   - Bấm trực tiếp vào tên `"Binh Tran"` khi hai người chưa kết bạn → server trả `403 NOT_FRIENDS`, app báo lỗi chung `"Không thể thực hiện thao tác. Vui lòng thử lại sau."`, không mở màn hình chat.
3. **Gửi lời mời & chấp nhận**:
   - Máy **An** bấm nút **Kết bạn** cạnh `"Binh Tran"` → nút đổi thành **Đã gửi**.
   - Máy **Bình** vào **Users → Bạn bè (`Friends`)**, thấy An trong mục **Lời mời kết bạn** → bấm **Chấp nhận**.
   - Cả hai máy đều thấy nhau trong mục **Bạn bè**; bấm vào tên nhau để mở chat 1-1 thành công.
4. **Chặn Chi**:
   - Trên máy **An**, tìm Chi ở **Users** (hoặc mở **Bạn bè** nếu đã kết bạn) → bấm **Chặn**.
   - Vào **Bạn bè** → mục **Đã chặn** xuất hiện Chi (kèm nút **Bỏ chặn**).
   - Sang máy **Chi**: tìm `"An "` ở **Users** → không ra kết quả; thử gửi lời mời kết bạn / tạo chat 1-1 với An đều bị từ chối; nếu trước đó đã có đoạn chat 1-1 với An thì thử gửi tin mới sẽ bị server chặn (`404`).

### 4.2 Demo Q5 — Nhóm chat & phân quyền server (S8)

1. **Tạo nhóm & mời theo đồng thuận**:
   - Máy **An** vào **Users → Nhóm mới (`Group`)**, chọn Bình, Chi, Dũng (tối đa 9 bạn + An = 10 người), bấm nút mũi tên góc dưới → nhập tên nhóm → bấm **Tạo nhóm**.
   - Máy **Bình, Chi, Dũng** mở **Users → Bạn bè (`Friends`)**, mục **Lời mời vào nhóm** hiện tên nhóm và `"Mời bởi An Nguyen"` → bấm **Chấp nhận** (nhấn mạnh: không ai bị ép vào nhóm nếu chưa bấm đồng ý).
2. **Nâng quyền `admin` bởi `owner`**:
   - Máy **An** vào cuộc trò chuyện nhóm → bấm vào tiêu đề nhóm mở **Chat Information (`ChatInfo`)** → thấy mình là **Chủ nhóm**, Bình/Chi/Dũng là **Thành viên**.
   - Bấm **Đặt quản trị** ở dòng Bình → Bình đổi thành **Quản trị viên**.
3. **Chứng minh quyền được kiểm tra ở server, không chỉ ẩn nút**:
   - Trên máy **Chi (`member`)**: mở **ChatInfo** → không có nút **Xóa** hay **Đặt quản trị**, chỉ có **Rời nhóm**.
   - Mở terminal dùng token của **Chi** gọi thẳng server (bỏ qua UI) thử đổi tên nhóm và kick Dũng:
     ```powershell
     # Member thử đổi tên nhóm -> 403 FORBIDDEN
     curl.exe --cacert infra/public/ca.crt -i -X PATCH "https://whisperchat.lan:8443/v1/groups/$GROUP_ID" `
       -H "Authorization: Bearer $TOKEN_CHI" -H "Content-Type: application/json" `
       -d '{"name":"Hijack"}'

     # Member thử kick thành viên khác -> 403 FORBIDDEN
     curl.exe --cacert infra/public/ca.crt -i -X DELETE "https://whisperchat.lan:8443/v1/groups/$GROUP_ID/members/$DUNG_ID" `
       -H "Authorization: Bearer $TOKEN_CHI"
     ```
   - Trên máy **Bình (`admin`)**: mở **ChatInfo** → chỉ thấy nút **Xóa** cạnh Chi và Dũng (`member`), không thấy cạnh An (`owner`). Dùng `curl` lấy token của Bình thử kick An (`owner`) → server trả **`403 FORBIDDEN`**:
     ```powershell
     # Admin thử kick owner -> 403 FORBIDDEN
     curl.exe --cacert infra/public/ca.crt -i -X DELETE "https://whisperchat.lan:8443/v1/groups/$GROUP_ID/members/$AN_ID" `
       -H "Authorization: Bearer $TOKEN_BINH"
     ```
   - Quay lại máy **Bình** trên app: bấm **Xóa** cạnh Chi → xác nhận → Chi bị kick thành công. Kiểm chứng trên máy Chi hoặc bằng `curl`: Chi gọi `GET /v1/chats/$GROUP_ID/roster` bị trả **`404`**, và tin mới An gửi sau đó không còn bọc khóa cho Chi.

### 4.3 Demo Q4 — Chống IDOR (Demo b tự động & `curl` bổ sung)

> **Cập nhật Đợt 2:** Script tự động `security-demo/b-idor/run.js` đã hoàn thiện cả `--self-test` và `--demo-only` (xem mục **Đợt 2** ở trên và `security-demo/b-idor/README.md`):
> ```powershell
> # Chạy tự kiểm chứng in-process (không cần Docker)
> node security-demo/b-idor/run.js --self-test
>
> # Chạy vào gateway HTTPS thật qua guard
> $env:NODE_EXTRA_CA_CERTS = "infra/public/ca.crt"
> $env:WC_DEMO_TOKEN_C = "<ACCESS_JWT_CUA_CHI>"
> node security-demo/b-idor/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 `
>   --chat-id=<CHAT_AB_UUID> --message-id=<MSG_UUID> --attachment-id=<ATT_UUID>
> ```

Nếu giảng viên muốn soi từng request bằng `curl` trực tiếp (với **Chi** là người ngoài cuộc trò chuyện của **An–Bình**):

```powershell
$BASE = "https://whisperchat.lan:8443/v1"
$GHOST = "30000000-0000-4000-8000-0000000000ff"

# 1. Chi thử đọc roster chat 1-1 của An-Bình -> 404 NOT_FOUND
curl.exe --cacert infra/public/ca.crt -i "$BASE/chats/$CHAT_AB/roster" -H "Authorization: Bearer $TOKEN_CHI"

# 2. So sánh với ID không hề tồn tại -> cùng mã 404 và cùng body {code:"NOT_FOUND",...} (không lộ chat tồn tại)
curl.exe --cacert infra/public/ca.crt -i "$BASE/chats/$GHOST/roster" -H "Authorization: Bearer $TOKEN_CHI"

# 3. Chi thử đọc danh sách thành viên nhóm riêng của An-Bình -> 404
curl.exe --cacert infra/public/ca.crt -i "$BASE/groups/$GROUP_AB/members" -H "Authorization: Bearer $TOKEN_CHI"

# 4. Chi thử sửa tên nhóm riêng của An-Bình -> 404 (không phải 403, không đổi dữ liệu)
curl.exe --cacert infra/public/ca.crt -i -X PATCH "$BASE/groups/$GROUP_AB" `
  -H "Authorization: Bearer $TOKEN_CHI" -H "Content-Type: application/json" -d '{"name":"pwn"}'

# 5. Chi thử đọc lịch sử tin nhắn chat An-Bình -> 404
curl.exe --cacert infra/public/ca.crt -i "$BASE/chats/$CHAT_AB/messages" -H "Authorization: Bearer $TOKEN_CHI"

# 6. User thường (Chi) thử gọi route quản trị -> 403 FORBIDDEN
curl.exe --cacert infra/public/ca.crt -i "$BASE/admin/audit" -H "Authorization: Bearer $TOKEN_CHI"
```

---

## 5. Câu hỏi giảng viên có thể hỏi & gợi ý trả lời

### 5.1 Các câu trọng tâm của Lát 3 (theo `docs/plan/04-team-split-and-demo.md` mục 7.3)

1. **Certificate Pinning khác TLS thường thế nào?**
   - TLS thông thường tin cậy mọi CA được cài trong máy (kể cả CA của proxy MITM nếu kẻ tấn công hoặc thiết bị đã cài CA đó). Certificate Pinning ghim trực tiếp hàm băm khóa công khai (SPKI SHA-256) của server nhóm vào ứng dụng, nên dù chứng chỉ giả có được một CA hợp lệ ký, ứng dụng vẫn từ chối kết nối. Nhóm luôn cấu hình kèm pin dự phòng để xoay chứng chỉ mà không làm chết app.
2. **Vì sao thư viện pinning ở tầng JS không đủ?**
   - Nhóm đã kiểm thử thực tế với `react-native-ssl-public-key-pinning`: thư viện JS này chỉ ghim được HTTP/fetch, **không ghim được WebSocket (WSS)**. Vì vậy nhóm dùng `<pin-set>` trong Android Network Security Config (`plugins/withNetworkSecurity.js`), áp dụng đồng bộ ở tầng native cho cả REST, upload/download file và Socket.IO WSS.
3. **RBAC được kiểm tra ở đâu?**
   - Kiểm tra ở **server cho mọi request**: kết hợp vai trò toàn cục (`user`/`admin` đọc từ DB), vai trò nhóm (`owner`/`admin`/`member` đọc dưới khóa dòng trong transaction) và quyền sở hữu/thành viên của từng đối tượng. Việc ẩn nút trên `ChatInfo.js` chỉ là lớp UX phụ, không phải rào chắn bảo mật.
4. **IDOR là gì và nhóm chống thế nào?**
   - IDOR là việc kẻ tấn công thay đổi ID đối tượng (`chatId`, `messageId`, `inviteId`, `attachmentId`...) trong request để đọc/sửa dữ liệu của người khác. Nhóm chống bằng cách luôn lấy định danh người gọi từ Bearer JWT đã xác thực (không lấy từ body), kiểm tra tư cách thành viên active / chủ sở hữu ở mọi route, và trả **`404 NOT_FOUND`** cho ID lạ hoặc đối tượng của người khác để không lộ tài nguyên có tồn tại hay không.
5. **`FLAG_SECURE` và root/emulator detection có tuyệt đối không?**
   - Không — đây là các lớp phòng thủ bổ sung (defense-in-depth). `FLAG_SECURE` chặn chụp/quay màn hình ở mức hệ điều hành và che Recent Apps nhưng không ngăn được camera bên ngoài chụp vào màn hình; root detection có thể bị hook/bypass nên nhóm chỉ dùng để **cảnh báo người dùng và ghi audit**, không tuyên bố chống tuyệt đối.

### 5.2 Câu hỏi mở rộng sát với code đã triển khai

6. **Vì sao người ngoài nhóm gọi `PATCH /v1/groups/:id` nhận `404`, trong khi `member` gọi cùng API lại nhận `403`?**
   - Vì `member` vốn đã có quyền biết và đọc nhóm đó, nên trả `403 FORBIDDEN` là rõ ràng và không rò rỉ thông tin. Ngược lại, người ngoài nhóm không được phép biết nhóm có tồn tại với ID đó hay không; trả `404` giống hệt ID không tồn tại giúp chặn dò quét ID nhóm.
7. **Khi admin kick một thành viên khỏi nhóm, làm sao chắc chắn người đó không đọc được tin nhắn mới? Còn tin cũ thì sao?**
   - Khi kick, server cập nhật `leftAt` và tăng `Chat.membershipVersion` trong cùng transaction (dùng chung thứ tự khóa dòng `Chat FOR UPDATE` → `User FOR SHARE` với luồng gửi tin). Gói tin cũ nếu gửi sau lúc kick sẽ bị từ chối `409 ROSTER_CHANGED`; máy gửi phải tải lại `GET /v1/chats/:id/roster` (không còn thiết bị người bị kick), đổi khóa `CK` mới và chỉ bọc khóa cho thành viên còn lại. Ngoài ra `isActiveMember` trả `false` nên người bị kick cũng bị chặn `404` khi đọc lịch sử từ server. *Giới hạn*: tin cũ đã tải và giải mã về máy người bị kick từ trước thì không thể thu hồi được.
8. **Vì sao cần thứ tự khóa dòng cố định (lock order) trong `PrismaAccessStore`?**
   - Khi nhiều request chạy song song (ví dụ 11 lời mời nhóm cùng bấm `accept` một lúc, hay vừa kick vừa gửi tin), nếu các transaction khóa bảng theo thứ tự khác nhau sẽ gây **deadlock** hoặc vượt quá giới hạn 10 thành viên. Nhóm quy ước thứ tự khóa cố định (`lockPair` → `Chat FOR UPDATE` → `User FOR SHARE` theo UUID tăng dần), đã có test đồng thời trên PostgreSQL thật trong `server/test/access-store.pg.test.ts`.
9. **Khi A chặn B mà trước đó đã có đoạn chat 1-1 thì chuyện gì xảy ra?**
   - `PUT /v1/blocks/:B` xóa luôn quan hệ bạn bè/lời mời chờ giữa hai người. Trong `ChatDirectory.isActiveMember`, với mọi chat loại `DIRECT`, nếu tồn tại bản ghi `Block` theo **bất kỳ chiều nào** thì trả `false` → cả hai bên đều bị server từ chối `404` khi gửi hoặc đọc tin trên chat 1-1 đó cho tới khi người chặn gỡ block. Riêng chat nhóm chung có cả hai người vẫn hoạt động bình thường.
10. **Vì sao tìm kiếm `GET /v1/users` bắt nhập ≥3 ký tự, chỉ tìm prefix và không trả email?**
    - Nhập tối thiểu 3 ký tự + giới hạn 20 kết quả/trang + keyset cursor để chống quét toàn bộ danh sách người dùng; escape các ký tự `%`, `_`, `\` trước khi `LIKE` để tránh người dùng gõ `%%%` lấy hết bảng; `userProfile` trong `server/src/chats/dto.ts` là object đóng chỉ gồm `id`, `displayName`, `about`, `createdAt`, tuyệt đối không serialize `normalizedEmail` hay `passwordHash`.
11. **Admin hệ thống có đọc được nội dung tin nhắn không?**
    - Không. Server và DB chỉ lưu ciphertext, không có khóa riêng của thiết bị; đồng thời ma trận quyền không cho admin vượt qua kiểm tra `membership` và `message_recipients` (audience).
12. **Giới hạn đã biết của đồ án (nên chủ động nêu trong phần kết, theo mục 7.4)?**
    - Bản chính chưa có forward secrecy (khóa tĩnh X25519); server vẫn thấy metadata (ai nhắn ai, thời điểm, kích thước gói, roster); không thu hồi được ảnh/tin người nhận đã lưu hoặc chụp bằng thiết bị ngoài; mất hết thiết bị đồng nghĩa mất lịch sử do không sao lưu khóa lên server; push FCM có thể bị chặn nếu người dùng force-stop app; hệ thống triển khai tự host trên LAN cho demo.

---

## Đợt 3: đã làm giúp thêm (07/12/2026)

Phần này mới hơn mục "CÒN LẠI" bên dưới; việc nào trùng thì tính là đã làm.

| Việc | File chính |
|---|---|
| Gateway dùng role DB chỉ đọc/ghi dữ liệu, không tạo hay xóa được bảng | `infra/scripts/Initialize-DbRole.ps1`, `compose.yaml` (`docker compose --profile migrate run --rm migrate`) |
| Demo f (MITM), h (SQL injection), i (dump DB), đều có `--self-test` | `security-demo/` |
| Ký release bằng khóa riêng, gỡ 2 quyền thừa | `plugins/withReleaseSigning.js`, `scripts/build-apk.ps1` |
| Push FCM chạy thật trên điện thoại | `docs/plan/p4-device-report.md` |
| Mời thêm bạn vào nhóm, chuyển chủ, giải tán | `src/screens/ChatInfo.js`, `Group.js` |

**Câu hay để trả lời về pinning:** đã thử chứng chỉ do chính CA của nhóm ký nhưng dùng khóa khác. Client chỉ tin CA thì bị đọc request, còn app từ chối, vì pin kiểm đúng khóa công khai của server.

**Còn lại:** tự chạy demo b, f, h, i; thử MITM riêng cho WebSocket trên app thật.

## 6. CÒN LẠI — Quân phải làm

> **Các mục đã xong ở Đợt 2 (đã gạch khỏi danh sách còn lại):**
> - ~~Truyền `reauth` & `limiter` vào `registerAccessSlice` trong `server/src/app.ts`~~
> - ~~Áp Rate Limit cho toàn bộ route Lát 3 (`server/src/rate-limit/limiter.ts`, `server/test/p2-ratelimit-l3.test.ts`)~~
> - ~~Presence Online/Offline server + app (`server/src/presence/`, `src/realtime/presenceStore.js`, `ChatHeader.js`, `Friends.js`)~~
> - ~~Push Notification phần code server + app (`server/src/push/`, `PUT/DELETE /devices/:id/push-token`, `src/services/notificationService.js`, `app.config.js`)~~ *(chỉ còn phần cấu hình hạ tầng FCM thật ở 6.1 bên dưới)*
> - ~~Caddy chỉ TLS 1.2/1.3 + HSTS, tắt HTTP (`infra/Caddyfile`, đã smoke-test tại `docs/plan/p2-stack-smoke.md`)~~
> - ~~Script Demo b — IDOR tự động (`security-demo/b-idor/run.js` có `--self-test` & `--demo-only`)~~
> - ~~Module & màn hình Admin (`server/src/admin/`, `server/scripts/make-admin.mjs`, `src/screens/Admin.js`, `Settings.js`, `App.js`)~~
> - ~~`FLAG_SECURE` toàn app (`usePreventScreenCapture()` trong `src/App.js`)~~
> - ~~Plugin hardening Manifest & tài liệu checklist (`plugins/withAndroidHardening.js`, `docs/security/manifest-checklist.md`)~~ *(còn bước build release R8 + ký keystore + soi merged manifest thật ở 6.4 bên dưới)*

**Những việc thật sự còn lại Quân cần hoàn thiện:**

### 6.1 Cấu hình FCM thật cho Push Notification (F6, Q3)
- Code server (`server/src/push/`) và app (`src/services/notificationService.js`, `app.config.js`) đã xong. Để điện thoại thật nhận được push `"Có tin nhắn mới"`, làm đúng thứ tự:
  1. Firebase project **`whisperchat-aef27`** đã tạo sẵn app Android **`com.whisperchat.app`** (khớp `expo.android.package` trong `app.config.js`).
  2. Xin owner file **`google-services.json`**, đặt ở **thư mục gốc repo** (`./google-services.json`). File này đã có trong `.gitignore`, **tuyệt đối không commit** (`app.config.js` tự động nhận khi file tồn tại).
  3. Trên Firebase Console → **Project settings → Service accounts** → bấm **Generate new private key** để tạo file JSON service account key (**BÍ MẬT tuyệt đối, không commit vào repo**).
  4. Tải service account key lên Expo bằng lệnh **`eas credentials`** (chọn Android → Push Notifications → FCM V1).
  5. Khi chạy gateway thật, cấu hình `EXPO_ACCESS_TOKEN` (hoặc `EXPO_PUSH_ENABLED=true`) để `ExpoPushSender` gửi push ra Expo Push Service, rồi kiểm thử thực tế kịch bản Q3 trên máy thật (đưa app vào nền / vuốt tắt app → gửi tin → nhận thông báo `"Có tin nhắn mới"` không lộ nội dung).

### 6.2 Phát hiện Root / Emulator / Debugger (A2, Q10)
- Tạo module `src/platform/integrity/` (chọn thư viện tương thích Expo 58 + New Architecture hoặc native module/plugin kiểm tra `su`/Magisk/`test-keys`, thuộc tính `Build` của emulator, `Debug.isDebuggerConnected()`).
- Khi phát hiện môi trường không an toàn: hiển thị banner cảnh báo rõ ràng cho người dùng và ghi nhận sự kiện audit; giữ cờ build riêng cho bản demo trên emulator để không tự chặn chính mình lúc thuyết trình.

### 6.3 Demo f — MITM & Certificate Pinning chạy với APK release (S3, Q7)
- `plugins/withNetworkSecurity.js` đã cài `<pin-set>` SPKI cho domain gateway (cấm cleartext, không tin user CA ở release, có biến build-time `WHISPERCHAT_PIN_TEST_OVERRIDE` cho negative test).
- Hoàn thiện script & hướng dẫn tại `security-demo/f-mitm-pinning/run.js` và `security-demo/f-mitm-pinning/README.md`.
- Chuẩn bị 2 bản APK (1 bản *control* không pin + cài CA proxy để chứng minh Burp/mitmproxy bắt được traffic, 1 bản *release* có pin) và chạy demo Q7 thật chứng minh cả REST lẫn WSS bị chặn với lỗi `Pin verification failed`.

### 6.4 Build release R8 + ký APK bằng release keystore riêng + soi merged manifest (A2, Q11)
- `plugins/withAndroidHardening.js` đã tự động cấu hình `allowBackup=false`, `dataExtractionRules`, `fullBackupContent`, `usesCleartextTraffic=false`, `exported=false` cho component ngoài launcher và `android.enableMinifyInReleaseBuilds=true`; quy trình kiểm chứng chi tiết đã viết sẵn trong `docs/security/manifest-checklist.md` (mục 4 và 5).
- Việc Quân cần thực hiện khi đóng băng code app:
  1. Tạo release keystore riêng **ngoài repo** (`.gitignore` đã chặn `*.jks`/`*.keystore`), cấu hình ký cho `buildTypes.release` (hoặc ký qua `eas credentials` / `apksigner`) — **không** dùng `debug.keystore`.
  2. Chạy `npx expo prebuild --platform android --clean --no-install` rồi build APK release (`npm run build:android:local` hoặc EAS production).
  3. Soi `android/app/build/intermediates/merged_manifests/release/processReleaseMainManifest/AndroidManifest.xml`, xác nhận `android/app/build/outputs/mapping/release/mapping.txt` (R8) + Hermes bytecode, chạy `apksigner verify --verbose --print-certs` (xác nhận không phải `CN=Android Debug`), rà soát `adb logcat` không log bí mật và cập nhật bảng kiểm mục 6 trong `docs/security/manifest-checklist.md`.

### 6.5 Kiểm tra trên thiết bị thật (Q1–Q11) & tùy chọn UI nhóm nâng cao
- Cài APK build thật lên điện thoại Android thật kết nối stack Docker (Caddy HTTPS + Gateway + PostgreSQL) để diễn tập trọn vẹn Q1–Q11:
  - **Q2**: bật/tắt chế độ máy bay kiểm tra chuyển Online → Offline trong `≤ 30s`.
  - **Q3**: nhận push FCM thật `"Có tin nhắn mới"` khi đưa app vào nền / tắt app.
  - **Q6**: đăng nhập tài khoản admin (đã chạy `make-admin.mjs` và đồng bộ `GET /v1/me` trả `globalRole` theo contract `1.4.0`), mở màn `Admin` xem audit và khóa user Chi trên máy thật.
  - **Q7**: thử Burp/mitmproxy giữa APK *control* và APK *release* có pinning.
  - **Q9**: chụp màn hình / quay màn hình trong chat và kiểm tra Recent Apps bị che.
  - **Q10–Q11**: kiểm tra cảnh báo Root/Emulator, `adb backup` bị từ chối và bằng chứng merged manifest + chữ ký release.
- *(Tùy chọn)* Nếu muốn demo trực tiếp các thao tác nhóm nâng cao (`rename`, `transfer-owner`, `dissolve`, mời thêm bạn) ngay trên giao diện thay vì `curl`: server đã mở hoàn chỉnh (kể cả `reauth`), chỉ cần bổ sung hàm vào `src/api/groupsApi.js` và nút tương ứng trên `src/screens/ChatInfo.js`.

---

## 7. Lưu ý

- **Đã kiểm chứng trên stack server thật (`docs/plan/p2-stack-smoke.md`)**: Docker Compose (`db` + `gateway` + `proxy` Caddy) đã chạy kiểm chứng thực tế TLS 1.2/1.3, từ chối TLS 1.1 (`ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION`), header `Strict-Transport-Security`, từ chối HTTP thường (`400`) và luồng đăng ký/đăng nhập/`GET /v1/me` thật với PostgreSQL qua `scripts/smoke-auth.mjs`. Các bộ test tự động (`vitest`, integration test PostgreSQL `access-store.pg.test.ts`, `jest`, `security-demo/b-idor/run.js --self-test`) đều đã chạy trên môi trường test.
- **Chưa chạy thử trên thiết bị Android thật / emulator**: toàn bộ phần app Lát 3 (kể cả Đợt 2: `ChatHeader`/`Friends` presence, `Admin.js`, `Settings.js`, `notificationService.js`, `usePreventScreenCapture`) mới kiểm chứng bằng Jest + `@testing-library/react-native` với HTTP/Socket/Expo mock. Chưa chạy thử luồng thật từ APK trên điện thoại qua Caddy HTTPS vào gateway + PostgreSQL.
- **Các hạng mục phụ thuộc hạ tầng/native bắt buộc phải kiểm tra trên thiết bị thật**:
  - Push FCM thật (cần `google-services.json`, service account key FCM, `eas credentials` và biến môi trường bật gửi push trên gateway).
  - Presence khi mất mạng thật (chế độ máy bay đo thời gian chuyển Offline `≤ 30s`).
  - Màn hình Admin trên app với `GET /v1/me` trả `globalRole` theo contract `1.4.0` (kiểm tra đồng bộ server/contract trước khi diễn tập).
  - `FLAG_SECURE` chặn chụp/quay màn hình và che Recent Apps (Q9).
  - Certificate Pinning trên APK release qua Burp/mitmproxy cho cả REST & WSS (Q7).
  - Phát hiện Root/Emulator/Debugger (Q10) và build APK release bật R8 + ký release keystore riêng + soi merged release manifest thật (Q11).
