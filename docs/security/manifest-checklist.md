# Android Manifest & Release Hardening Checklist (A2 / Q11)

Tài liệu kiểm chứng cấu hình bảo mật Android của **WhisperChat Secure** (`com.whisperchat.app`), đối chiếu **Amendment A2** (mục 2, 3, 8 trong `docs/plan/02-final-plan.md`), kịch bản demo **Q11** (`docs/plan/04-team-split-and-demo.md`) và **OWASP MASVS** (`MASVS-STORAGE`, `MASVS-NETWORK`, `MASVS-PLATFORM`, `MASVS-RESILIENCE`).

Các quy tắc manifest và backup được tự động áp dụng trong mỗi lần `npx expo prebuild` thông qua các Expo config plugin:
- `plugins/withAndroidHardening.js` (`allowBackup=false`, `dataExtractionRules`, `fullBackupContent`, `usesCleartextTraffic=false`, `exported=false` cho component ngoài launcher, `android.enableMinifyInReleaseBuilds=true`, chỉ đặt `debuggable=true` khi `EXPO_PUBLIC_QA_CAPTURE=1` ở bản QA nội bộ)
- `plugins/withNetworkSecurity.js` (`networkSecurityConfig`, cấm cleartext, không tin user CA ở release, `<pin-set>` SPKI cho gateway)
- `plugins/withGradleArch.js` (giới hạn ABI `arm64-v8a,x86_64`, cấu hình CMake)
- `plugins/withReleaseSigning.js` (đọc đường dẫn properties keystore từ `WHISPERCHAT_KEYSTORE_PROPERTIES`; fail build nếu đặt biến mà thiếu file, không âm thầm quay về debug key)
- `expo-camera` plugin (bật quyền `CAMERA` với mô tả tiếng Việt để quét mã QR Safety Number; tắt `recordAudioAndroid: false`, `microphonePermission: false`)

---

## 1. Bảng kiểm quyền (`<uses-permission>`) và nguyên tắc tối thiểu

| Quyền (`android:name`) | Nguồn phát sinh | Bắt buộc cho tính năng? | Lý do / Phạm vi | Hành động trên bản Release |
|---|---|---|---|---|
| `android.permission.INTERNET` | Manifest chính | **Có** | Giao tiếp HTTPS REST & WSS Socket.IO với gateway (qua TLS 1.2/1.3 + SPKI pinning) | Giữ nguyên |
| `android.permission.POST_NOTIFICATIONS` | `expo-notifications` (Android 13+ / API 33+) | **Có** | Hiển thị thông báo đẩy generic `"Có tin nhắn mới"` (F6, Q3), không kèm nội dung tin | Giữ nguyên, xin runtime permission |
| `android.permission.VIBRATE` | `expo-notifications` | **Có** | Rung nhẹ khi có thông báo tin nhắn mới | Giữ nguyên |
| `android.permission.USE_BIOMETRIC` / `USE_FINGERPRINT` | `expo-local-authentication` (merged từ AAR) | **Có** | Cổng khóa sinh trắc học (S7, H6) qua `BiometricPrompt` & Android Keystore | Giữ nguyên |
| `android.permission.READ_EXTERNAL_STORAGE` (`maxSdkVersion="32"`) | `expo-image-picker` / template Android ≤ 12 | **Có điều kiện** | Chọn ảnh/tệp đính kèm trên Android ≤ 12; Android 13+ dùng Photo Picker / SAF không cần quyền rộng | Giới hạn `maxSdkVersion="32"` |
| `android.permission.WRITE_EXTERNAL_STORAGE` (`maxSdkVersion="32"`) | Template Android ≤ 12 | **Có điều kiện** | Tương thích lưu tệp tạm trên Android ≤ 12; không dùng trên Android 13+ | Giới hạn `maxSdkVersion="32"`; xóa nếu không cần trên API ≤ 32 |
| `android.permission.CAMERA` | `expo-camera` plugin | **Có** | Quét mã QR Safety Number (F4 / Q2) để xác minh khóa công khai trực tiếp; không xin quyền micro | Giữ nguyên kèm giải trình quyền tiếng Việt; tắt `recordAudioAndroid: false` |
| `android.permission.RECORD_AUDIO` | Template / AAR | **Không** | Phiên bản hiện tại không ghi âm / gọi thoại | Đã gỡ bằng `android.blockedPermissions` (`tools:node="remove"`) |
| `android.permission.SYSTEM_ALERT_WINDOW` | React Native DevSupport | **Không** | Không cần ở bản release; rủi ro overlay nếu giữ lại | Đã gỡ bằng `android.blockedPermissions` (`tools:node="remove"`) |

> **Các quyền nhạy cảm tuyệt đối KHÔNG xin:** `READ_CONTACTS`, `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `READ_SMS`, `READ_CALL_LOG`, `RECORD_AUDIO`, `SYSTEM_ALERT_WINDOW`, `MANAGE_EXTERNAL_STORAGE`, `REQUEST_INSTALL_PACKAGES`.

---

## 2. Hardening `AndroidManifest.xml` & Components

| Hạng mục | Yêu cầu (A2 / Q11) | Cấu hình triển khai | Cách kiểm chứng |
|---|---|---|---|
| **Tắt sao lưu (`allowBackup`)** | `android:allowBackup="false"` | `plugins/withAndroidHardening.js` đặt `android:allowBackup="false"` kèm `tools:replace="android:allowBackup"` trên `<application>` | Xem `<application>` trong merged release manifest; chạy `adb backup com.whisperchat.app` phải bị từ chối / rỗng |
| **Chặn Cloud Backup & Device Transfer (API 31+)** | `dataExtractionRules` loại trừ toàn bộ | `plugins/withAndroidHardening.js` sinh `res/xml/data_extraction_rules.xml` (`<exclude domain="root|file|database|sharedpref|external" path="." />` cho cả `cloud-backup` và `device-transfer`) và gắn `android:dataExtractionRules="@xml/data_extraction_rules"` | Kiểm tra file XML sinh ra sau `npx expo prebuild` |
| **Chặn Auto Backup (API ≤ 30)** | `fullBackupContent` loại trừ toàn bộ | `plugins/withAndroidHardening.js` sinh `res/xml/backup_rules.xml` loại trừ toàn bộ 5 domain và gắn `android:fullBackupContent="@xml/backup_rules"` | Kiểm tra file XML sinh ra sau `npx expo prebuild` |
| **Component `exported=false`** | Mọi `activity`, `activity-alias`, `service`, `receiver`, `provider` ngoài launcher đặt `android:exported="false"` | `plugins/withAndroidHardening.js` chỉ giữ `android:exported="true"` cho `.MainActivity` có cặp `ACTION_MAIN` + `CATEGORY_LAUNCHER`; mọi component khác trong manifest ứng dụng buộc `android:exported="false"` | Duyệt toàn bộ thẻ component trong `merged_manifests/release/processReleaseMainManifest/AndroidManifest.xml`; với component từ thư viện ngoài (vd. FCM receiver), chỉ giữ `exported="true"` khi có bảo vệ `android:permission` mức hệ thống (`com.google.android.c2dm.permission.SEND`) |
| **Deep link** | Không mở deep link không kiểm soát; nếu có phải validate tham số | Ứng dụng hiện **không** khai báo custom URL scheme/App Link trên `.MainActivity` | Xác nhận `.MainActivity` chỉ có duy nhất `MAIN`/`LAUNCHER` intent-filter |
| **Cấm `debuggable` ở release** | `android:debuggable` không xuất hiện hoặc `false` trong release APK | AGP tự đặt `debuggable=false` cho `buildTypes.release`; không hard-code `android:debuggable="true"` trong manifest (chỉ cho phép bật tạm khi build bản QA nội bộ với `EXPO_PUBLIC_QA_CAPTURE=1` có banner `"QA BUILD - KHÔNG DÙNG DEMO"`) | `aapt2 dump badging app-release.apk` không có `application-debuggable` |

---

## 3. Bảo vệ tầng mạng (No Cleartext + SPKI Pinning)

| Hạng mục | Cấu hình | Nguồn |
|---|---|---|
| **Cấm cleartext ở Manifest** | `android:usesCleartextTraffic="false"` | `plugins/withAndroidHardening.js` |
| **Cấm cleartext ở Network Security Config** | `<base-config cleartextTrafficPermitted="false">` và `<domain-config cleartextTrafficPermitted="false">` | `plugins/withNetworkSecurity.js` → `res/xml/network_security_config.xml` |
| **Không tin cậy User CA ở release** | `<base-config>` chỉ có `<certificates src="system" />` (không có `src="user"`) | `plugins/withNetworkSecurity.js` |
| **Giới hạn phạm vi Custom Demo CA** | `<certificates src="@raw/custom_ca" />` chỉ gắn riêng cho `<domain-config>` của gateway, không áp dụng toàn cục | `plugins/withNetworkSecurity.js` |
| **Certificate Pinning cho REST + WSS** | `<pin-set expiration="...">` chứa 2 SPKI SHA-256 pin (chính + dự phòng) đọc từ `infra/public/pins.json`; áp dụng ở tầng native cho cả fetch/REST, upload/download file và Socket.IO WSS | `plugins/withNetworkSecurity.js` |
| **Kiểm tra build flag test** | Biến `WHISPERCHAT_PIN_TEST_OVERRIDE` không có tiền tố `EXPO_PUBLIC_` (không vào JS bundle) và **cấm đặt** khi build APK phát hành | `plugins/withNetworkSecurity.js` |

---

## 4. Release Hardening: R8/ProGuard, Hermes Bytecode & Log Redaction

1. **R8 / ProGuard (A2 mục 8)**:
   - `plugins/withAndroidHardening.js` thiết lập `android.enableMinifyInReleaseBuilds=true` trong `android/gradle.properties`.
   - Trong `android/app/build.gradle`: `buildTypes.release` đọc `enableMinifyInReleaseBuilds` → `minifyEnabled true`, sử dụng `proguard-android-optimize.txt` + `proguard-rules.pro`.
   - Xác minh: sau khi chạy `.\gradlew.bat assembleRelease`, kiểm tra file mapping được sinh tại `android/app/build/outputs/mapping/release/mapping.txt` và lớp Java/Kotlin ứng dụng đã được rút gọn/obfuscate.
2. **Hermes Bytecode**:
   - `hermesEnabled=true` trong `android/gradle.properties`.
   - JS bundle trong release APK được biên dịch sang Hermes bytecode (`index.android.bundle` bắt đầu bằng Hermes magic bytes, không ở dạng JS nguồn rõ).
   - Xác minh: giải nén `assets/index.android.bundle` từ APK release và kiểm tra bằng `file` hoặc đọc 8 byte đầu (Hermes bytecode header `c6 1f bc 03 c1 03 19 1f`).
3. **Không log bí mật ở client**:
   - Không in `accessToken`, `refreshToken`, `password`, private key (`ed25519Seed`, `x25519SecretKey`), `localRootKey` hoặc plaintext tin nhắn ra `console.log` / `adb logcat`.
   - Kiểm chứng trước demo bằng `adb logcat -s ReactNativeJS` trong lúc đăng nhập, gửi tin và refresh token.

---

## 5. Ký APK Release bằng Release Keystore riêng (A2 mục 8)

> **Triển khai chính thức:** `plugins/withReleaseSigning.js` đọc đường dẫn file `.properties` từ biến môi trường `WHISPERCHAT_KEYSTORE_PROPERTIES` (ví dụ `D:\secrets\whisperchat-release.properties`). Nếu biến `WHISPERCHAT_KEYSTORE_PROPERTIES` được đặt nhưng file không tồn tại hoặc thiếu khóa bắt buộc, quá trình prebuild và Gradle build sẽ **lỗi ngay lập tức**, tuyệt đối không âm thầm rơi về `signingConfigs.debug`. File `*.jks`, `*.keystore` và `*.properties` chứa mật khẩu luôn nằm ngoài repo và không bao giờ đưa vào git.

### 5.1 Tạo release keystore (lưu ngoài repo)

```powershell
keytool -genkeypair -v -storetype PKCS12 `
  -keystore "$env:USERPROFILE\.whisperchat-secrets\whisperchat-release.keystore" `
  -alias whisperchat-release `
  -keyalg RSA -keysize 3072 -validity 3650
```

### 5.2 Ký APK release

- **Cách 1 — EAS Build (khuyến nghị khi build trên cloud/CI):** cấu hình keystore qua `eas credentials` (Android → Build Credentials) và chạy `npm run build:android:eas:production`.
- **Cách 2 — Build cục bộ bằng Gradle:** truyền biến môi trường / `~/.gradle/gradle.properties` (ngoài repo) vào `signingConfigs.release` trong `android/app/build.gradle`, hoặc ký hậu kỳ APK unsigned/aligned bằng `apksigner`:
  ```powershell
  apksigner sign --ks "$env:USERPROFILE\.whisperchat-secrets\whisperchat-release.keystore" `
    --ks-key-alias whisperchat-release `
    --out app-release-signed.apk app-release-unsigned.apk
  ```

### 5.3 Lệnh lấy bằng chứng cho Q11 (chạy sau khi build release APK)

```powershell
# 1. Áp dụng toàn bộ config plugin (bao gồm withAndroidHardening và withNetworkSecurity)
npx expo prebuild --platform android --clean --no-install

# 2. Build release APK
npm run build:android:local

# 3. Kiểm tra merged release manifest (allowBackup=false, dataExtractionRules, fullBackupContent, usesCleartextTraffic=false, exported, quyền)
Get-Content android/app/build/intermediates/merged_manifests/release/processReleaseMainManifest/AndroidManifest.xml

# 4. Kiểm tra chữ ký APK release (xác nhận KHÔNG phải "CN=Android Debug")
apksigner verify --verbose --print-certs android/app/build/outputs/apk/release/app-release.apk

# 5. Kiểm tra R8 mapping đã sinh
Test-Path android/app/build/outputs/mapping/release/mapping.txt

# 6. Kiểm tra adb backup bị từ chối trên máy/emulator cài APK release
adb backup -f backup.ab com.whisperchat.app
```

---

## 6. Bảng tổng hợp trạng thái kiểm chứng

| Hạng mục | Trạng thái | Ghi chú |
|---|---|---|
| `plugins/withAndroidHardening.js` cài `allowBackup=false`, `dataExtractionRules`, `fullBackupContent`, `usesCleartextTraffic=false`, `exported=false`, R8, QA gate | **Đã triển khai & kiểm tra đơn vị** | Đăng ký trong `app.config.js`; mặc định `debuggable=false` và bật `usePreventScreenCapture` |
| `plugins/withReleaseSigning.js` đọc `WHISPERCHAT_KEYSTORE_PROPERTIES` (fail-closed) | **Đã triển khai & kiểm tra đơn vị** | Đăng ký trong `app.config.js` |
| `android.blockedPermissions` gỡ `SYSTEM_ALERT_WINDOW`, `RECORD_AUDIO` + `expo-camera` không micro | **Đã triển khai** | Kiểm chứng trên merged release manifest & `aapt2 dump permissions` |
| `plugins/withNetworkSecurity.js` cấm cleartext, không trust user CA, SPKI `<pin-set>` | **Đã triển khai** | Đăng ký trong `app.config.js` |
| `app.config.js` gắn `android.googleServicesFile` có điều kiện (`fs.existsSync`) | **Đã triển khai** | Tự động bỏ qua nếu máy không có `google-services.json` |
| Kiểm tra merged release manifest, R8 mapping & chữ ký release APK thật | **Đã kiểm chứng trên 3 APK arm64** | Xác minh `apksigner verify` cùng chữ ký release và `aapt2 dump badging/permissions` |
