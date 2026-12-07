# Kế hoạch chuẩn bị báo cáo — WhisperChat Secure

Môn: An toàn và bảo mật phát triển phần mềm di động
Ngày lập: 30/11/2026 · Người lập: suThyy
Căn cứ: code trên `main` (`2c260e5`), `docs/plan/02-final-plan.md`, `docs/plan/04-team-split-and-demo.md`, `docs/report/limitations.md`, `docs/handover/L1-Hai.md`, `docs/handover/L3-Quan.md`, `docs/plan/p2-stack-smoke.md`, `docs/plan/apk-build-report.md`.

---

## 0. Thông điệp chính của báo cáo

Báo cáo đi theo ba tầng, mỗi tầng trả lời một câu hỏi:

1. **Nền tảng bắt buộc** — "Ứng dụng có làm đúng những điều mọi phần mềm phải làm không?" (mật khẩu, phiên, phân quyền, cơ sở dữ liệu, truyền tải, lưu trữ trên máy, log, bí mật).
2. **Nâng cao** — "Nếu server hoặc mạng không còn đáng tin thì sao?" (E2EE, toàn vẹn tin nhắn, mã hóa tệp, chống tráo khóa).
3. **Phòng thủ nhiều lớp (defense in depth)** — "Giả sử một lớp đã thủng (lộ DB, lộ token, lộ khóa, mất máy, bị MITM), kẻ tấn công lấy được gì và lớp nào còn chặn lại?"

Mỗi cơ chế trình bày theo cùng một khuôn **4 bước**:

> **Mối đe dọa** (nếu không làm thì chuyện gì xảy ra) → **Cơ chế** (làm gì, ở file nào) → **Demo tấn công** (thử phá và bị chặn) → **Giới hạn còn lại** (nói trước khi bị hỏi).

---

## 1. Khung báo cáo đề xuất

| Chương | Nội dung | Ai trình bày |
|---|---|---|
| 1. Giới thiệu | Bài toán, phạm vi 8 chức năng + 10 cơ chế (đề cương), kiến trúc tổng | Bạn |
| 2. Mô hình mối đe dọa | Tài sản cần bảo vệ, tác nhân tấn công, ranh giới tin cậy (server được tin để làm gì, không được tin về điều gì) | Bạn |
| 3. Bảo mật nền tảng (bắt buộc) | Mục 2 của kế hoạch này | Hải + Quân (+ Bạn phần DB) |
| 4. Bảo mật nâng cao | Mục 3 | Bạn |
| 5. Phòng thủ nhiều lớp và kịch bản "giả định bị lộ" | Mục 4 | Cả nhóm |
| 6. Kiểm thử và demo tấn công | Mục 5 + bảng kết quả test tự động | Mỗi người demo phần của mình |
| 7. Đối chiếu chuẩn | OWASP MASVS v2 và OWASP Mobile Top 10 (2024) — mục 7 | Bạn |
| 8. Giới hạn và hướng phát triển | `docs/report/limitations.md` (FS/PCS, X3DH + Double Ratchet, PQ, MLS) + các mục chưa làm | Bạn |
| Phụ lục | Lệnh chạy, ảnh bằng chứng, contract API, kết quả test | — |

---

## 2. Bảo mật nền tảng — phần "bắt buộc phải có"

Trạng thái: ✅ đã có và có bằng chứng · 🟡 có một phần · ❌ chưa có.

### 2.1 Lưu trữ mật khẩu
| | |
|---|---|
| Mối đe dọa | Lộ bảng `users` → đọc thẳng mật khẩu (nếu lưu rõ) hoặc bẻ nhanh bằng GPU/rainbow table (nếu dùng MD5/SHA-256). |
| Cơ chế | Argon2id `m=64 MiB, t=3, p=1`, salt 16 byte ngẫu nhiên/người dùng, chuỗi PHC (`server/src/auth/password.ts`). Mật khẩu 12–128 ký tự, không cắt bớt. Email không tồn tại vẫn băm "giả" (dummy hash) để thời gian phản hồi giống nhau. Lỗi đăng nhập chung "sai email hoặc mật khẩu". |
| Bằng chứng | DB thật: cột `passwordHash` dạng `$argon2id$v=19$m=65536,t=3,p=1$…` (đã kiểm trên tài khoản `suthy`). Test: 2 user cùng mật khẩu → hash khác. |
| Demo | H1: mở bảng `User`, chỉ ra hash + salt khác nhau. Có thể thêm: thử bẻ hash bằng hashcat trong 60 giây → so tốc độ Argon2id với SHA-256 (con số minh họa). |
| Trạng thái | ✅ |
| Giới hạn | Đổi mật khẩu đã có, đã thử trên máy thật. Chưa có quên mật khẩu. |

### 2.2 Xác thực và quản lý phiên
| | |
|---|---|
| Mối đe dọa | Token bị đánh cắp dùng mãi; refresh token bị sao chép dùng song song; không đăng xuất được thiết bị bị mất. |
| Cơ chế | Access JWT ES256 sống 15 phút, `alg` cố định, `kid` allowlist, mỗi request còn kiểm phiên trong DB (`server/src/sessions/verifier.ts`). Refresh token opaque, DB chỉ lưu SHA-256, xoay vòng mỗi lần dùng; dùng lại token cũ → thu hồi cả "family" + ngắt socket + ghi audit. Thu hồi phiên/thiết bị: ghi DB trước rồi ngắt socket ≤1s. Socket xác thực bằng JWT ở handshake, không đặt token trên URL. |
| Bằng chứng | Test `server/test/auth-*.test.ts`, `p2-sessions-devices.test.ts`; demo e `--self-test` 5/5 (ngắt socket ~5ms). |
| Demo | H2 (soi JWT trên jwt.io: chỉ có `sub, sid, did, exp…`), H4 = demo e (dùng lại refresh), H5 (thu hồi phiên từ màn Thiết bị & phiên → máy kia bị đăng xuất). |
| Trạng thái | ✅ (H5 chưa chạy trên 2 máy thật) |
| Giới hạn | Duyệt thiết bị mới bằng thiết bị cũ đã có (chữ ký Ed25519 + mã so 30 số), có test tự động; chưa chạy giữa hai điện thoại thật. |

### 2.3 Phân quyền và chống IDOR
| | |
|---|---|
| Mối đe dọa | Đổi ID trong request để đọc chat/tin/tệp người khác; member tự cấp quyền admin; user thường gọi API admin. |
| Cơ chế | Mọi quyền kiểm ở server: vai trò hệ thống (user/admin đọc từ DB, không tin JWT) + vai trò nhóm (owner/admin/member) + audience thiết bị của từng tin. ID lạ → 404 (không lộ tồn tại); hành động cấm → 403 (`server/src/policy/`, `chats/`, `groups/`, `admin/`). Khóa hàng theo thứ tự cố định để không có race condition khi đổi vai trò. |
| Bằng chứng | Demo b `--self-test` 6/6; test `policy-authz`, `group-permissions`, `p2-admin`. |
| Demo | Q4 = demo b (user C gọi API của A–B → 404; user thường gọi `/admin/*` → 403), Q5 (member thử kick → 403 dù sửa app hiện nút). |
| Trạng thái | ✅ |

### 2.4 An toàn cơ sở dữ liệu
| Mục | Cách làm trong WhisperChat | Trạng thái |
|---|---|---|
| Chống SQL injection | Prisma + truy vấn tham số hóa (`$1::uuid`), không ghép chuỗi từ input. | ✅ (nên thêm demo — mục 5) |
| DB không lộ ra mạng | PostgreSQL chỉ ở mạng Docker nội bộ; `compose.yaml` chỉ publish cổng 8443 của Caddy. | ✅ |
| Không lưu dữ liệu nhạy cảm dạng rõ | Mật khẩu: Argon2id. Refresh token: chỉ SHA-256. Tin nhắn/tệp: chỉ ciphertext E2EE (server không có khóa). Không lưu khóa riêng của thiết bị. | ✅ |
| Tối thiểu dữ liệu | Tìm kiếm không trả email; push không chứa nội dung/chatId. | ✅ |
| Ràng buộc toàn vẹn | FK, unique, check; giới hạn 10 thành viên/3 thiết bị kiểm trong transaction. | ✅ |
| Nhật ký kiểm toán | Bảng `AuditEvent`: đăng ký, đăng nhập, refresh reuse, thu hồi phiên/thiết bị, khóa user, push token, recall — không ghi token/mật khẩu. | ✅ |
| Rate limit bền vững | Token bucket lưu trong Postgres → restart server không reset bộ đếm. | ✅ |
| Quyền tối thiểu cho tài khoản DB | Gateway dùng role riêng, chỉ có quyền DML; đã thử `DROP` và `CREATE` bị từ chối. | ✅ |
| Mã hóa DB khi nằm trên đĩa, sao lưu | Volume Postgres chưa mã hóa, chưa có backup. Nội dung chat vẫn an toàn nhờ E2EE, nhưng metadata thì không. | ❌ ghi vào giới hạn |

### 2.5 Bảo mật đường truyền
| | |
|---|---|
| Mối đe dọa | Nghe lén Wi-Fi công cộng; giả mạo server bằng CA giả (MITM). |
| Cơ chế | Caddy chỉ cho TLS 1.2/1.3, HSTS 1 năm, không phục vụ HTTP (`infra/Caddyfile`). App: Android Network Security Config cấm cleartext, chỉ tin CA của nhóm cho domain gateway, **pin SPKI** (chính + dự phòng) cho cả REST lẫn WebSocket (`plugins/withNetworkSecurity.js`). Socket.IO chỉ dùng websocket. |
| Bằng chứng | `docs/plan/p2-stack-smoke.md`: TLS 1.1 bị từ chối, có HSTS, HTTP bị từ chối. Bản debug gọi Metro qua HTTP bị chính Android chặn (cleartext policy). |
| Demo | Q8 (`curl --tlsv1.1` bị từ chối, `curl -I` thấy HSTS), Q7 = demo f (MITM): app thật từ chối cả CA giả lẫn chứng chỉ do CA của nhóm ký nhưng khác khóa. |
| Trạng thái | ✅ với REST; WSS chưa thử riêng trên app thật |

### 2.6 Kiểm tra đầu vào và giới hạn tài nguyên
- Body tối đa 256 KiB, schema chặt (từ chối trường lạ, JSON trùng khóa), kiểm độ dài base64/UUID trước khi chạy crypto.
- Rate limit theo IP + tài khoản + thiết bị cho đăng nhập, đăng ký, refresh, tìm kiếm, kết bạn, nhóm; trả 429 + `Retry-After`; trễ lũy tiến 1/2/4/8/16/30s, **không khóa vĩnh viễn** (tránh bị khóa tài khoản người khác).
- Demo: H3 = demo a `--self-test` 6/6. ✅

### 2.7 Lưu trữ trên thiết bị
| | |
|---|---|
| Mối đe dọa | Mất máy, máy bị root, `adb backup`, app khác đọc dữ liệu. |
| Cơ chế | Khóa riêng thiết bị + refresh token trong SecureStore (mã hóa bằng khóa trong Android Keystore). Access token chỉ trong RAM. Outbox mã hóa AES-256-GCM từng bản ghi. `allowBackup=false` + loại trừ toàn bộ khỏi backup (`plugins/withAndroidHardening.js`). |
| Demo | H7 = demo g: quét dữ liệu app bằng `run-as` (bản QA), không thấy tin hay ảnh dạng rõ. |
| Trạng thái | 🟡 demo g đạt với `run-as`; chưa thử trên máy root, chưa có bằng chứng "hardware-backed" |

### 2.8 Bảo vệ ứng dụng trên thiết bị
| Mục | Trạng thái |
|---|---|
| Khóa sinh trắc khi mở app / quay lại sau 30s, fail-closed khi hủy (S7) | ✅ (đã chạy trên máy thật) |
| Chặn chụp/quay màn hình, che Recent Apps (FLAG_SECURE) | ✅ (screencap ra file 0 byte) |
| Xóa EXIF/GPS ảnh trước khi gửi, kiểm tra MIME + magic bytes | ✅ (đã thử gửi ảnh có GPS trên máy thật) |
| Tự xóa clipboard sau 30s | ✅ |
| R8/minify + Hermes bytecode | ✅ |
| Ký APK bằng release key riêng | ✅ |
| Gỡ quyền thừa (`SYSTEM_ALERT_WINDOW`, `RECORD_AUDIO`) | ✅ |
| Phát hiện root/emulator/debugger (cảnh báo + audit) | ✅ |

### 2.9 Log và quản lý bí mật
- Log server (Pino) che các trường xác thực và E2EE; không log token/mật khẩu/plaintext ở client.
- Bí mật (khóa ký JWT, khóa TLS, mật khẩu DB, `google-services.json`, service account FCM) nằm ngoài git (`.gitignore`), khóa FCM chỉ nạp vào Expo. ✅

---

## 3. Bảo mật nâng cao

| Cơ chế | Mối đe dọa được giải quyết | Cách làm | Demo | Trạng thái |
|---|---|---|---|---|
| E2EE `wc-e2ee-v1` (S1) | Server/DB bị lộ hoặc admin tò mò đọc tin | Mỗi tin một khóa CK 32 byte → AES-256-GCM; CK bọc riêng cho từng thiết bị bằng X25519 + HKDF-SHA256; ký Ed25519 (`src/security/`) | B2: mở bảng `Message` chỉ thấy ciphertext | ✅ (đã kiểm trên DB demo) |
| AES-256-GCM (S2) | Đọc/sửa dữ liệu khi không có khóa | Nonce 12 byte ngẫu nhiên mỗi lần, tag 16 byte, AAD gắn header + danh sách người nhận | B3 (giải thích sơ đồ) | ✅ |
| Toàn vẹn tin nhắn (S10) | Server/kẻ trung gian sửa tin, phát lại tin cũ | Chữ ký Ed25519 trên toàn bộ envelope; server kiểm chữ ký thật + idempotency + counter; máy nhận kiểm chữ ký → GCM trước khi hiển thị | B4 = demo c (14/14), B5 = demo d (9/9) | ✅ |
| Mã hóa tệp (WCFILE1) | File trên server bị lấy trộm | Khóa riêng mỗi tệp, kiểm hash bản mã đã ký trước khi giải mã | B7: mở `objects/*.bin` thấy dữ liệu rác | ✅ (ảnh đã thử trên máy; PDF chưa) |
| Chống tráo khóa công khai | Server ác ý thay khóa để đọc lén | Safety number (so 2 bên), chặn gửi khi có thiết bị hoặc thành viên lạ cho tới khi người dùng xác nhận | B10 | ✅ (quét QR chưa thử giữa hai điện thoại) |
| Nhóm và kick | Người bị kick vẫn đọc tin mới | Mỗi tin bọc khóa theo roster hiện tại (rosterRevision/rosterHash ký trong envelope) | B6 | ✅ (đã thử trên máy) |
| Thu hồi / tự hủy | Tin nhạy cảm tồn tại mãi | Lệnh thu hồi ký Ed25519, ≤10 phút; server từ chối trả tin hết hạn theo đồng hồ server kể cả khi job dọn dẹp dừng | B8 | ✅ |
| Push không lộ nội dung | Màn hình khóa / Google thấy nội dung | Payload cố định "Có tin nhắn mới", không chatId, không người gửi | Q3 | ✅ khi app ở nền; ColorOS coi vuốt tắt là buộc dừng nên khi đó không nhận push |

---

## 4. Phòng thủ nhiều lớp — kịch bản "giả định bị lộ"

Đây là phần nên làm thành **một bảng lớn trong báo cáo + 3–4 demo trực tiếp**. Mỗi dòng trả lời: lộ gì → kẻ tấn công làm được gì → lớp nào chặn → còn rủi ro gì.

| # | Giả định | Kẻ tấn công làm được | Lớp bảo vệ còn lại | Rủi ro còn lại | Demo |
|---|---|---|---|---|---|
| 1 | **Toàn bộ DB bị dump** | Thấy email, tên, metadata (ai nhắn ai, lúc nào, kích thước) | Mật khẩu chỉ là Argon2id; refresh token chỉ là SHA-256 (không dùng được); tin/tệp là ciphertext, server không có khóa | Metadata lộ; mật khẩu yếu vẫn có thể bị bẻ chậm | B2 + H1 (soi DB) |
| 2 | **Server bị chiếm quyền / admin xấu** | Đọc DB, chặn hoặc xóa tin, sửa ciphertext, thử tráo khóa công khai | E2EE (không đọc được); chữ ký Ed25519 + GCM (sửa → máy nhận báo "Không xác thực được tin nhắn"); safety number (phát hiện tráo khóa) | Có thể chặn/trễ tin, thấy metadata | B4 = demo c, B10 |
| 3 | **Access token bị lộ** | Gọi API tối đa 15 phút | Hết hạn nhanh; mỗi request kiểm phiên → thu hồi phiên là chặn ngay; vẫn không đọc được nội dung (cần khóa thiết bị) | 15 phút nếu không ai thu hồi | H5 |
| 4 | **Refresh token bị lộ** | Lấy access token mới | Xoay vòng: lần dùng lại thứ hai (của kẻ trộm hoặc chủ) → thu hồi cả family, ngắt socket, ghi audit | Kẻ trộm dùng trước được đến lúc chủ dùng lại | H4 = demo e |
| 5 | **Mật khẩu bị lộ** | Đăng nhập trên máy lạ | Máy lạ chỉ nhận `pending`, không có quyền chat và không có khóa giải mã tin cũ; rate limit chặn dò | Người dùng bị lừa tự duyệt máy lạ mà không so mã | H5 (pending) |
| 6 | **Khóa riêng của một thiết bị bị lộ** | Giải mã tin gửi tới thiết bị đó (kể cả tin cũ, vì chưa có forward secrecy) | Không ảnh hưởng thiết bị/người khác; thu hồi thiết bị → không nhận tin mới | Không có FS/PCS → nêu giới hạn, hướng X3DH + Double Ratchet | limitations.md |
| 7 | **Mất điện thoại (đang khóa)** | Gần như không gì | Khóa màn hình + Keystore + khóa sinh trắc của app; thu hồi thiết bị từ máy khác | — | H6 |
| 8 | **Máy bị root / dump bộ nhớ app** | Đọc file của app | Chỉ thấy ciphertext (outbox AES-GCM, SecureStore bọc bằng Keystore), không có mật khẩu/refresh token/khóa riêng dạng rõ | Lúc app đang mở khóa, bộ nhớ JS có thể bị đọc | H7 = demo g |
| 9 | **MITM trên Wi-Fi (CA giả)** | Chặn bắt traffic | Pin SPKI cho REST + WSS → kết nối bị từ chối; dù vượt TLS vẫn chỉ thấy ciphertext E2EE | — | Q7 = demo f |
| 10 | **Tấn công trực tiếp hệ thống** (brute force, IDOR, replay, SQLi, body lớn) | Dò mật khẩu, đọc dữ liệu người khác, phát lại tin | Rate limit bền vững; kiểm quyền server + 404; idempotency + counter + chữ ký; truy vấn tham số; body cap | Không có WAF/IDS (ngoài phạm vi) | demo a, b, d, (SQLi đề xuất) |

---

## 5. Danh sách demo tấn công

| Demo | Kịch bản | Lệnh | Kết quả mong đợi | Trạng thái |
|---|---|---|---|---|
| a | Brute-force đăng nhập | `node security-demo/a-bruteforce/run.js --self-test` | 429 + Retry-After, trễ tăng dần, restart server vẫn bị chặn | ✅ 6/6 |
| b | IDOR | `node security-demo/b-idor/run.js --self-test` | 404 với ID người khác, 403 với `/admin/*` | ✅ 6/6 |
| c | Sửa 1 byte ciphertext trong DB | `node security-demo/c-tamper/run.js --self-test` | Server chặn trước khi lưu; máy nhận báo lỗi chung | ✅ 14/14 |
| d | Replay / đổi messageId / counter | `node security-demo/d-replay/run.js --self-test` | 200 không nhân đôi; 409; chữ ký sai bị từ chối | ✅ 9/9 |
| e | Dùng lại refresh token | `node security-demo/e-refresh-reuse/run.js --self-test` | Family bị thu hồi, socket bị ngắt | ✅ 5/5 |
| f | MITM bằng mitmproxy/Burp | `security-demo/f-mitm-pinning` | Bản control (không pin) thấy traffic; bản release báo `Pin verification failed` cho REST + WSS | ✅ REST, WSS chưa thử riêng |
| g | Dump dữ liệu app trên emulator root | `security-demo/g-at-rest` | Chỉ thấy ciphertext; `adb backup` bị từ chối | ✅ bằng `run-as`, chưa thử trên máy root |
| h | SQL injection | `security-demo/h-sqli` | Payload `' OR 1=1 --` ở tìm kiếm/đăng nhập không có tác dụng (truy vấn tham số), trả kết quả rỗng/400 | ✅ |
| i | Dump DB "kẻ trộm lấy được backup" | `security-demo/i-db-dump`: đọc bảng `User`, `Message`, `RefreshToken` | Hash Argon2id, refresh chỉ là SHA-256, tin chỉ là ciphertext → không dùng được | ✅ |

Mỗi demo trong báo cáo cần: **ảnh trước/sau**, **một câu "nếu không có cơ chế này thì…"**, và **một câu giới hạn**.

---

## 6. Việc cần làm trước khi nộp (ưu tiên giảm dần)

Cập nhật 08/12/2026: việc 3 (trừ WSS), 4 (bằng `run-as`, không root), 5, 6, 7 đã xong; việc 10 đã có code. Còn lại: H5, QR và duyệt thiết bị cần điện thoại thứ hai; thử trước đường hotspot; việc 8 và 9 cho báo cáo.

| # | Việc | Phục vụ | Ước lượng | Ai |
|---|---|---|---|---|
| 1 | Chạy B1, B7, B8, Q1, Q3, H5, H6 giữa điện thoại + emulator; chụp bằng chứng (ngoài app vì FLAG_SECURE) | Chương 6 | 1–2 giờ | Cả nhóm |
| 2 | Chốt cách kết nối demo (hotspot `192.168.137.1` hoặc cáp USB + `adb reverse`) | Ngày demo | 30–40 phút nếu hotspot | Bạn |
| 3 | Demo f (MITM) với APK release + bản control không pin | S3 | 1–2 giờ | Quân |
| 4 | Demo g (dump at-rest trên emulator root) | S6 | 1 giờ | Hải |
| 5 | Demo SQLi + demo "dump DB" (i) | Chương 3 – DB | 30–60 phút | Bạn |
| 6 | Role DB quyền tối thiểu (role riêng cho gateway, chỉ DML, migration chạy bằng role owner) | An toàn DB | 30–60 phút | Bạn/Quân |
| 7 | Ký APK bằng release key, gỡ 2 quyền thừa, soi lại merged manifest | Q11 | 30 phút | Quân |
| 8 | Bảng đối chiếu MASVS + Mobile Top 10 (mục 7) | Chương 7 | 30 phút | Bạn |
| 9 | Ảnh/sơ đồ: kiến trúc, đường đi 1 tin nhắn, luồng refresh, bảng "giả định bị lộ" | Toàn báo cáo | 1 giờ | Bạn |
| 10 | (Nếu còn giờ) root detection cảnh báo; đổi mật khẩu; duyệt thiết bị | Bổ sung | — | Hải/Quân |

---

## 7. Đối chiếu chuẩn (khung cho chương 7)

| OWASP MASVS v2 | WhisperChat | Bằng chứng |
|---|---|---|
| MASVS-STORAGE | SecureStore/Keystore, outbox AES-GCM, allowBackup=false | 2.7, demo g |
| MASVS-CRYPTO | Thư viện @noble (đã kiểm), vector RFC/NIST, nonce ngẫu nhiên, không tự chế primitive | `tests/security/vectors.json` |
| MASVS-AUTH | Argon2id, JWT ngắn hạn + refresh rotation, sinh trắc, reauth | 2.1, 2.2 |
| MASVS-NETWORK | TLS 1.2/1.3, HSTS, SPKI pinning REST + WSS | 2.5, demo f |
| MASVS-PLATFORM | FLAG_SECURE, exported=false, không cleartext | 2.8 |
| MASVS-CODE | Kiểm tra đầu vào, phụ thuộc pin version, R8 | 2.6 |
| MASVS-RESILIENCE | R8; phát hiện root/emulator/debugger ở mức cảnh báo | 2.8 |
| MASVS-PRIVACY | Push không nội dung, tìm kiếm không lộ email, xóa EXIF, tìm kiếm tin chạy trên máy | 3 |

OWASP Mobile Top 10 (2024) cần nêu ít nhất: M1 Improper Credential Usage, M3 Insecure Authentication/Authorization, M5 Insecure Communication, M8 Security Misconfiguration, M9 Insecure Data Storage, M10 Insufficient Cryptography — mỗi mục chỉ ra cơ chế tương ứng ở mục 2–3.

---

## 8. Câu hỏi giảng viên nên chuẩn bị (bổ sung cho file 04 mục 7)

- Vì sao Argon2id mà không phải bcrypt/SHA-256? Tham số chọn thế nào?
- JWT bị lộ thì sao? Sao không dùng session cookie?
- Server có đọc được tin không? Admin có đọc được không? Nếu server bị hack thì sao?
- Nonce GCM trùng thì sao? AAD chứa gì, vì sao?
- Vì sao kiểm quyền ở server chứ không chỉ ẩn nút?
- Vì sao trả 404 thay vì 403 với ID lạ?
- Pinning khác TLS thường thế nào? Đổi chứng chỉ thì app có chết không (pin dự phòng)?
- Không có forward secrecy nghĩa là gì? Bao giờ cần Double Ratchet/MLS?
- DB bị lộ thì những gì an toàn, những gì không?
- Tại sao không khóa vĩnh viễn tài khoản sau N lần sai?
