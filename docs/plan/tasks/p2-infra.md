# p2-infra — TLS/HSTS, hardening Android, demo a/b/e, chạy thử stack thật (antigravity)

Repo: D:\ForIntern\WhisperChat-Ctere1 (nhánh làm việc feat/extras-p2). Cùng thư mục còn worker SERVER (server/) và worker APP (src/). Bạn CHỈ sửa các file liệt kê dưới.

Đọc trước: docs/plan/04-team-split-and-demo.md mục 4 (H3, H4, Q4, Q7, Q8, Q11) và mục 7.3; docs/plan/02-final-plan.md Amendment A1 mục 6, A2 mục 2–3, 8; docs/handover/L1-Hai.md, L3-Quan.md mục "CÒN LẠI"; infra/Caddyfile, compose.yaml, server/README.md, plugins/withNetworkSecurity.js, app.config.js, security-demo/README.md, security-demo/lib/guard.js, security-demo/c-tamper (mẫu cách viết demo có --self-test).

## Việc (theo thứ tự)
1. infra/Caddyfile: chỉ TLS 1.2/1.3 (`protocols tls1.2 tls1.3`), thêm `Strict-Transport-Security "max-age=31536000"`; không phục vụ http.
2. Hardening Android qua config plugin mới plugins/withAndroidHardening.js: `android:allowBackup="false"`, dataExtractionRules/fullBackupContent loại trừ toàn bộ, component không cần thiết `exported=false`. Đăng ký plugin trong app.config.js, và thêm `android.googleServicesFile: './google-services.json'` CHỈ khi file tồn tại (đọc bằng fs.existsSync trong app.config.js). Viết docs/security/manifest-checklist.md (quyền và lý do, exported, cleartext, R8, ký release).
3. Demo: security-demo/a-bruteforce, b-idor, e-refresh-reuse — hoàn thiện run.js theo mẫu c-tamper: chế độ `--self-test` dựng gateway in-process (như server tests) với assertion PASS/FAIL (a: 429 + Retry-After + trễ tăng; b: user C gọi chat/roster/tin/file của A–B → 404, user thường gọi /admin/* → 403 nếu route admin đã có, không thì bỏ qua và ghi rõ; e: dùng lại refresh R1 → family bị thu hồi, access cũ bị từ chối) và chế độ `--demo-only` qua guard. Cập nhật README từng demo.
4. Chạy thử stack thật bằng docker compose (sau khi bước 1–3 xong): `node server/scripts/gen-jwt-key.mjs`; nếu thiếu infra/secrets hoặc server/.env thì chạy `infra/scripts/Initialize-DevSecrets.ps1 -LanIp <IP LAN hiện tại>` (KHÔNG dùng -Force nếu đã có); `docker compose build gateway`, `docker compose up -d`, `docker compose run --rm gateway npm run migrate`; kiểm `/v1/health` qua curl theo server/README.md; kiểm TLS: `curl --tlsv1.1 --tls-max 1.1` bị từ chối, `curl -I` có Strict-Transport-Security; đăng ký 2 tài khoản bằng script Node nhỏ trong security-demo/lib hoặc scripts/ (dùng src/security để tạo khóa + ký đúng định dạng auth) rồi gọi GET /me. Ghi kết quả (lệnh + output rút gọn) vào docs/plan/p2-stack-smoke.md. Xong thì `docker compose down` (KHÔNG -v, không xóa volume/image).

## ĐƯỢC sửa
infra/Caddyfile, plugins/withAndroidHardening.js, app.config.js (chỉ plugin + googleServicesFile), docs/security/manifest-checklist.md, security-demo/a-bruteforce/, b-idor/, e-refresh-reuse/, scripts/ (file mới cho smoke test), docs/plan/p2-stack-smoke.md. KHÔNG sửa server/, src/, contracts/, compose.yaml (cần đổi → ask).

## Xong khi
Các `--self-test` của a, b, e exit 0; `npx jest --runInBand security-demo` exit 0; smoke test có bằng chứng health + TLS + đăng ký/đăng nhập thật; báo cáo lệnh + exit code.

## Luật chung
- Lệnh chạy foreground, timeout ≤10 phút (docker build có thể lâu); KHÔNG kết thúc lượt khi lệnh còn chạy nền; chỉ kết thúc bằng worker_done (hoặc ask).
- KHÔNG npm ci/npm install, KHÔNG thêm dependency. KHÔNG docker prune, KHÔNG xóa image/volume. KHÔNG git commit/push/branch/checkout/stash.
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author. Không in bí mật (mật khẩu DB, khóa) ra báo cáo.
- Báo cáo trung thực.
