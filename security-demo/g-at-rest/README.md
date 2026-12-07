# g) Kiểm tra lưu trữ tại chỗ (at-rest) trên thiết bị & mã hóa outbox

| | |
|---|---|
| Task | T-07, T-12, T-17, T-21 |
| MASVS group | MASVS-STORAGE, MASVS-CRYPTO |
| Destructive | Không — cần `--demo-only` |
| Endpoint (contract v1.0.0) | `(không gọi API) adb shell /data/data/com.whisperchat.app trên emulator rooted` |
| Trạng thái | `--self-test` hoàn thiện (kiểm chứng AES-256-GCM outbox + SecureStore + manifest APK). Quét live trên emulator cần AVD Google APIs (`userdebug`) root được qua `adb root`. |

## Prerequisites
- Emulator **Google APIs (`google_apis`, non-Play-Store userdebug)** có thể `adb root`, đã cài `D:\ForIntern\apk\whisperchat-emulator-release.apk` (PIN `1234` nếu có lock screen).
- **Không** chạy trên điện thoại thật hay AVD `google_apis_playstore` (production build chặn `adb root`).
- Không tải system-image mới khi chưa được điều phối viên/người dùng cho phép.

## Các bước
1. Kiểm tra outbox AES-256-GCM (`src/services/chatMessageService.js`) và `SecureStore` (`src/platform/security/secureStorage.js`): xác nhận dữ liệu lưu trong `AsyncStorage` chỉ là ciphertext có AAD gắn `uid/deviceId/chatId/messageId`, không có canary plaintext/mật khẩu/token/khóa riêng; giải mã bằng key sai hoặc AAD sai đều thất bại.
2. Kiểm tra APK `D:\ForIntern\apk\whisperchat-emulator-release.apk`: `android:allowBackup="false"`, `dataExtractionRules`, `fullBackupContent`, `usesCleartextTraffic="false"`.
3. (Chế độ live `--demo-only` khi có emulator root được): `adb -s emulator-* root`, pull `/data/data/com.whisperchat.app` vào thư mục tạm, quét toàn bộ file tìm canary plaintext, email, password, JWT/refresh token, khóa bí mật (0 match), kiểm tra `adb backup` bị từ chối rồi xóa thư mục dump tạm.

## Expected result
Không có plaintext tin nhắn, mật khẩu, refresh token hay private key trong AsyncStorage/dump ngoài SecureStore/Keystore; giải mã với key sai thất bại; `allowBackup=false`.

## Machine assertions
- [ ] 0 match canary plaintext/password/refresh token/private key trong AsyncStorage và bản dump
- [ ] Giải mã bản ghi outbox với key sai hoặc AAD sai → `OUTBOX_INTEGRITY_FAILED` (GCM tag fail)
- [ ] Private key thiết bị, refresh token, local root key chỉ đi qua `SecureStore`, không nằm trong `AsyncStorage`
- [ ] `whisperchat-emulator-release.apk` bật `allowBackup=false` + backup exclusion rules

## Chạy
```sh
node security-demo/g-at-rest/run.js --self-test
node security-demo/g-at-rest/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 --dry-run
node security-demo/g-at-rest/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 --canary=WC_CANARY
```
> Nếu máy không có AVD `google_apis` root được (`adb root` báo `adbd cannot run as root in production builds` hoặc không có emulator), chế độ `--demo-only` sẽ thoát mã `2` và ghi rõ yêu cầu AVD Google APIs.

Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa hiện thực.
