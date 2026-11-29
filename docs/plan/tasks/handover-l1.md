# handover-l1 — viết docs/handover/L1-Hai.md (antigravity)

Mục tiêu: file bàn giao tiếng Việt cho Hải (Lát 1) đọc để HIỂU phần đã được làm giúp và tự trả lời giảng viên. Chỉ viết tài liệu, KHÔNG sửa code.

Nguồn để đọc (đọc code thật, không đoán):
- docs/plan/04-team-split-and-demo.md (mục 1, 2, 4.1 H1–H8, 7.1, 7.4), docs/plan/02-final-plan.md mục 3 và mục 6 (auth, rate limit).
- Server: server/src/auth/ (password.ts, jwt.ts, service.ts, routes.ts, prisma-store.ts), server/src/sessions/ (verifier.ts, socket-registry.ts), server/src/devices/key-directory.ts, server/src/rate-limit/, server/src/users/, server/src/audit/, server/src/app.ts (phần auth + socket handshake), server/scripts/gen-jwt-key.mjs, compose.yaml, server/.env.example, server/test/auth-*.ts, limits-rate.test.ts, socket-auth.test.ts.
- App: src/api/authApi.js, src/platform/security/ (authSigning, secureStorage, authSession, authInput), src/contexts/AuthenticatedUserContext.js, src/screens/Login.js, SignUp.js, Account.js, Profile.js, tests/client/auth-*.
- Báo cáo worker app: C:\Users\DELL\AppData\Local\Temp\claude\edaf30b5d539d31b\05ea79fe-ee52-49f0-959e-f0ebc7851951\scratchpad\l1-auth-app-report.md (nếu đọc được).

## Nội dung bắt buộc của docs/handover/L1-Hai.md
1. Tiêu đề, rồi dòng: "Người làm giúp: suThyy — ngày 29/11/2026". Không nhắc AI/Claude/agent ở bất kỳ đâu.
2. Bảng "Đã làm giúp" (ưu tiên 1): task gốc (T-05, T-06 rate-limit, T-08 phần auth client), cơ chế (S4 JWT & Refresh, S5 Argon2id, S9 Rate limiting, một phần S6 lưu khóa trong SecureStore), file chính, lệnh test.
3. Giải thích dễ hiểu từng cơ chế, có sơ đồ luồng (mermaid hoặc danh sách bước): đăng ký (sinh khóa thiết bị X25519+Ed25519, ký device bundle và proof — ghi đúng định dạng "whisperchat/device-bundle/v1" và "whisperchat/auth-proof/v1"), đăng nhập, access JWT ES256 15 phút (claims), refresh xoay vòng + phát hiện dùng lại → thu hồi cả family + ngắt socket, Argon2id tham số và vì sao, rate limit token bucket Postgres + trễ lũy tiến, socket handshake bằng JWT, cách auth nối vào Lát 2 (AccessTokenVerifier, DeviceKeyDirectory, setL2SessionProvider).
4. Cách chạy: tạo khóa JWT (gen-jwt-key.mjs), biến môi trường, docker compose, lệnh test (server npm test, test pg với container tạm, jest tests/client/auth).
5. Cách demo H1–H4 bằng lệnh/thao tác cụ thể (H3 demo a và H4 demo e: script chưa có thì ghi rõ cách demo thủ công bằng curl và ghi là việc còn lại).
6. Câu hỏi giảng viên có thể hỏi + trả lời (dựa 04 mục 7.1, mở rộng theo code thật).
7. "CÒN LẠI — Hải phải làm" (đủ, có gợi ý file/hướng làm): duyệt thiết bị mới bằng thiết bị cũ; danh sách/thu hồi thiết bị & phiên + ngắt socket (F8, H5); khóa sinh trắc (S7, H6); chứng minh Android Keystore + demo g (S6, H7); script demo a, e; hồ sơ/avatar/đổi mật khẩu/xóa tài khoản (F1, H8 — hiện màn Account hiện "Chưa hỗ trợ"); audit log UI; allowBackup=false; reauth.
8. Mục "Lưu ý": phần nào chưa chạy trên thiết bị thật.

## ĐƯỢC sửa
Chỉ tạo docs/handover/L1-Hai.md.

## Luật chung
- Không chạy lệnh dài; nếu chạy thì foreground, timeout ≤5 phút; KHÔNG kết thúc lượt khi lệnh còn chạy nền.
- KHÔNG git commit/push/branch/checkout/stash. KHÔNG sửa code.
- Xong thì gửi worker_done kèm số dòng của file và danh sách mục.
