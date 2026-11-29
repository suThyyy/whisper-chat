# l1-auth-app — Lát 1 (Hải) ưu tiên 1, phần APP (Sonnet)

Bối cảnh: Hải chưa làm gì; owner (suThyy) làm hộ phần ưu tiên 1. Repo: D:\ForIntern\WhisperChat-Ctere1, nhánh feat/l1-auth (đã có toàn bộ Lát 2). Một worker khác (Opus) làm phần SERVER song song (server/) — bạn chỉ làm app, bám contract.

Đọc: contracts/openapi.yaml (/auth/challenge, /auth/register, /auth/login, /auth/refresh, /auth/logout, /me, DeviceBundle, DeviceProof, token responses, PendingEnrollmentResponse); docs/plan/02-final-plan.md mục 3 (Enrollment và Android storage); src/security/API.md (generateDeviceKeys, exportDeviceSecrets/importDeviceSecrets, JCS, base64url, Ed25519); src/services/l2Session.js (setL2SessionProvider — cách Lát 2 nhận phiên); src/api/messagesApi.js (httpClient, base URL); src/contexts/AuthenticatedUserContext.js, src/screens/Login.js, SignUp.js, src/App.js (đang dùng Firebase).

## Định dạng chữ ký (LEAD chốt — server làm đúng như vậy)
- bundleSignature = Ed25519(ed25519Private, UTF8("whisperchat/device-bundle/v1") || 0x00 || UTF8(JCS({deviceId, keyVersion, x25519Public, ed25519Public}))).
- proof.signature = Ed25519(ed25519Private, UTF8("whisperchat/auth-proof/v1") || 0x00 || UTF8(JCS({challengeId, challenge, purpose, deviceId}))).
- Đặt 2 hàm `deviceBundleSigningBytes`, `authProofSigningBytes` trong src/platform/security/. Nếu file `server/test/fixtures/auth-signing.vector.json` đã có (worker server tạo) thì viết test đối chiếu; chưa có thì ghi rõ trong báo cáo.

## Việc (theo thứ tự)
1. `src/api/auth*.js`: challenge, register, login (xử lý 200 token / 202 pending / 401 / 429 Retry-After), refresh, logout, me; dùng cùng httpClient/base URL như messagesApi.
2. `src/platform/security/`: SecureStore (expo-secure-store) lưu khóa riêng thiết bị theo uid + deviceId/keyVersion, và refresh token; access token chỉ giữ trong RAM; refresh single-flight (nhiều request 401 cùng lúc → một lần refresh); logout xóa refresh token + trạng thái RAM (giữ khóa thiết bị theo plan). Không dùng AsyncStorage cho bí mật. Không log token/khóa.
3. `src/contexts/Auth*`: thay Firebase auth bằng gateway (đăng ký sinh khóa thiết bị mới bằng generateDeviceKeys, xin challenge purpose phù hợp, ký bundle + proof); trạng thái pending hiển thị thông báo "Thiết bị mới cần được duyệt" (chưa làm luồng duyệt). Sau khi đăng nhập gọi `setL2SessionProvider` với accessToken getter (tự refresh), uid, deviceId, keyVersion, khóa thiết bị; logout gọi clearL2SessionProvider.
4. `src/screens/Login.js`, `SignUp.js`: giữ giao diện, đổi logic sang context mới; lỗi hiển thị chung, không lộ email có tồn tại hay không; mật khẩu 12–128 ký tự.
5. `src/App.js`: chỉ phần điều hướng Auth/Main theo trạng thái đăng nhập mới. `app.config.js`: thêm plugin `expo-secure-store` (chỉ dòng plugin).
6. Test `tests/client/auth-*.test.js` (jest, mock expo-secure-store và fetch): đăng ký gửi đúng bundle/proof (verify chữ ký bằng @noble), refresh single-flight, 401 → refresh → retry một lần, logout xóa refresh token, không có token trong AsyncStorage, pending hiển thị đúng.

## ĐƯỢC sửa
src/api/auth*, src/platform/security/, src/contexts/Auth*, src/screens/Login.js, src/screens/SignUp.js, src/App.js (chỉ điều hướng Auth/Main), app.config.js (chỉ thêm plugin), tests/client/auth-*.
KHÔNG sửa: server/, src/security/, src/services/l2*.js, src/realtime/, các screen khác, contracts/.

## Xong khi
`npx jest --runInBand tests/client/auth` exit 0; `npx eslint` trên các file của bạn 0 lỗi; cuối cùng `npm test` và `npm run lint` toàn bộ (báo kết quả, kể cả lỗi không phải của bạn). Báo cáo ghi đúng dòng đã đổi trong App.js và app.config.js, và phần chưa chạy trên thiết bị.

## Luật chung
- Hôm nay 29/11, đã quá hạn đóng băng; mục tiêu xong càng sớm càng tốt (≤3 giờ).
- Repo dùng chung với worker SERVER (server/). CHỈ sửa file trong danh sách ĐƯỢC sửa.
- node_modules gốc đang được LEAD cài lại bằng npm ci: chưa có `node_modules/.bin/jest` thì đọc/viết code trước, chạy test sau. KHÔNG `npm ci`/`npm install`, KHÔNG thêm dependency (cần → ask).
- KHÔNG git commit/push/branch/checkout/stash. contracts/: KHÔNG sửa (thiếu → ask).
- KHÔNG ghi Claude/AI/agent nào là tác giả hay co-author ở bất kỳ đâu.
- Không log mật khẩu/khóa/token; lỗi xác thực trả thông báo chung. Comment ít.
- Báo cáo trung thực: lệnh + exit code; phần nào test thật, phần nào chưa chạy.
