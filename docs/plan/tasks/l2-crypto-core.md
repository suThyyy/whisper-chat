# l2-crypto-core — lõi E2EE src/security/ (claude)
Mục tiêu: hiện thực protocol wc-e2ee-v1 đúng 02-final-plan.md mục 5, bằng @noble/ciphers|curves|hashes 2.4.0 (đã cài), JS thuần chạy được trên Node (jest) và Hermes (không dùng Buffer/crypto của Node trong code sản phẩm; dùng react-native-get-random-values/globalThis.crypto.getRandomValues).
Gồm: keygen (X25519 + Ed25519 tách seed), JCS RFC 8785 + từ chối duplicate key/unknown field/base64 sai, base64url không padding, HKDF info = "whisperchat/keywrap/v1" + 0x00 + JCS(context), salt 32B ngẫu nhiên, wrapAAD, AES-256-GCM (CK 32B mới mỗi tin, nonce 12B ngẫu nhiên mỗi lần), wrap cho MỌI thiết bị trong roster kể cả thiết bị người gửi, reject X25519 all-zero, ký/verify Ed25519 trên "whisperchat/envelope/v1"+0x00+JCS(envelope không signature), rosterHash, encode/decode envelope theo contracts/e2ee-envelope.schema.json, định dạng file WCFILE1 (magic || nonce12 || ct || tag16, AAD file theo mục 5), fingerprint + safety number (sắp xếp, không phụ thuộc thứ tự).
Thứ tự receiver: schema → verify chữ ký → unwrap → GCM → mới parse; mọi lỗi trả MỘT lỗi chung (không lộ nguyên nhân).
Test (tests/security/*): golden vectors cố định (JCS, HKDF RFC 5869, AES-GCM NIST, Ed25519 RFC 8032, X25519 RFC 7748), round trip direct + group 10 người×3 thiết bị, sửa 1 byte ở từng trường (ciphertext, tag, AAD, recipients, wrap, signature, header) → fail, đổi chat/messageId/recipient → fail, nonce không trùng qua 1000 lần mã hóa, file WCFILE1 round trip + sửa → fail. Xuất vectors ra tests/security/vectors.json để server (crypto-verification) và Hermes dùng lại.
ĐƯỢC sửa: src/security/, tests/security/. KHÔNG sửa package.json (cần thêm gì thì `ask`).
Xong khi: `npm test -- tests/security` exit 0, `npm run lint` exit 0; báo cáo liệt kê API công khai (hàm + chữ ký) để opencode/claude-server dùng.
CẤM (áp dụng mọi task Lát 2):
- KHÔNG git commit/push/branch (LEAD commit sau review).
- KHÔNG xóa dữ liệu ngoài repo (cache, Recycle Bin, Docker prune...). Thiếu dung lượng (ổ D rất ít chỗ) thì `ask`.
- KHÔNG chạy server phụ trên cổng 8443 (gateway thật dùng).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author trong code, commit, docs.
- Không log plaintext/khóa/token; không fallback plaintext khi giải mã lỗi.
- Không sửa vùng của Hải (auth, sessions, devices, users, rate-limit, audit, platform/security, screens Login/SignUp/Profile/Account/Devices/LockScreen) và Quân (friends, groups, chats, policy, presence, push, admin, plugins/, Caddyfile, screens Users/Friends/Group*/ChatInfo/Admin/Settings). contracts/ đã đóng băng: muốn đổi thì `ask`.
- Báo lỗi trung thực: phần nào đã chạy test thật, phần nào suy luận. Nêu rõ lệnh + exit code.
- Đọc docs/plan/02-final-plan.md (mục 4, 5, 6) và contracts/ trước khi làm.
