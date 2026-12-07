# Báo cáo Build APK (FCM), Chạy Stack HTTPS & Kiểm thử Android Emulator

- **Ngày thực hiện:** 2026-11-29
- **Repository:** `D:\ForIntern\WhisperChat-Ctere1` (nhánh `main`, không commit, không đổi nhánh, không sửa mã nguồn `src/`, `server/`, `contracts/`, `app.config.js`, `package.json`)
- **Môi trường:** Windows 11 (`LongPathsEnabled = 0`), JDK `17` (`C:\Program Files\Java\jdk-17`), Android SDK Build-Tools `37.0.0`, NDK `27.1.12297006`, CMake `3.22.1`, Docker Compose v2, AVD `Pixel_8_Pro` (`x86_64`, Android 14 / API 34, `google_apis_playstore`).

> Báo cáo này **không** chứa bí mật (`google-services.json`, khóa API, JWT/TLS private key, token, mật khẩu DB hay mật khẩu tài khoản thử nghiệm).

---

## 1. Kiểm tra cấu hình Expo (`expo config`)

```powershell
npx expo config --type public --json
```

- **Exit code:** `0`
- **Kết quả xác nhận:**
  - `android.package`: `"com.whisperchat.app"`
  - `android.googleServicesFile`: `"./google-services.json"` (file `google-services.json` tồn tại ở gốc repo và đã gitignored)
  - `extra.eas.projectId`: `"bf0194fe-2c73-4b3e-9795-b4bcd279221b"`
  - `newArchEnabled`: `true`
  - `plugins`: `expo-font`, `expo-notifications`, `expo-video`, `expo-secure-store`, `./plugins/withGradleArch`, `./plugins/withNetworkSecurity`, `./plugins/withAndroidHardening`

---

## 2. Prebuild Android & Build Debug / Release APK

### 2.1 Expo Prebuild

```powershell
npx expo prebuild --platform android --clean --no-install
```

*(Dùng `--no-install` để tuân thủ quy định không chạy `npm install`/`npm ci`.)*

- **Exit code:** `0`
- **Xác nhận artifact sinh trong `android/`:**
  - `android/app/google-services.json`: tồn tại (`com.google.gms:google-services:4.4.4` được gắn vào `android/build.gradle`)
  - `android/app/src/main/res/raw/custom_ca.crt`: tồn tại
  - `android/app/src/main/res/xml/network_security_config.xml`: tồn tại (`cleartextTrafficPermitted="false"`, domain `whisperchat.local`, `10.0.2.2`, `192.168.52.74`, 2 SHA-256 SPKI pin hạn `2029-02-18`, không trust user CA)
  - `android/gradle.properties`: `reactNativeArchitectures=arm64-v8a,x86_64`, `android.enableMinifyInReleaseBuilds=true`, `hermesEnabled=true`
  - 3 NTFS Directory Junctions trong `node_modules` (`react-native-reanimated/android/Common`, `react-native-gesture-handler/android/shared`, `react-native-worklets/android/Common`) đã tồn tại sẵn.

### 2.2 Vấn đề môi trường gặp phải khi build & cách xử lý không sửa mã nguồn

1. **Java mặc định là JDK 25:** Đã đặt `$env:JAVA_HOME = "C:\Program Files\Java\jdk-17"` và ưu tiên `$env:JAVA_HOME\bin` trong `PATH` theo mục 1.1 `docs/BUILD-ANDROID.md`.
2. **OOM `clang++` khi biên dịch C++ song song trên máy 16 GB RAM:**
   - Lần chạy đầu `.\gradlew.bat assembleDebug -PreactNativeArchitectures=x86_64` thất bại (**exit code `1`**) do `LLVM ERROR: out of memory` / `Insufficient system resources (0x5AA)` khi nhiều subproject CMake (`reanimated`, `worklets`, `gesture-handler`, `screens`) chạy song song.
   - Khắc phục: dừng daemon cũ (`.\gradlew.bat --stop`) và chạy với `--no-parallel --max-workers=1` cùng giới hạn heap JVM.
3. **Lỗi Windows `MAX_PATH` (>260 ký tự, `LongPathsEnabled = 0`) theo mục 2.1–2.2 `docs/BUILD-ANDROID.md`:**
   - Ninja báo lỗi vượt 260 ký tự trên `:react-native-reanimated` (`mkdir(CMakeFiles/reanimated.dir/...): No such file or directory`, **exit code `1`**) và trên `:app:buildCMakeRelWithDebInfo[arm64-v8a]` (`Stat(...RNGestureHandlerDetectorShadowNode.cpp.o): Filename longer than 260 characters`, **exit code `1`**).
   - Junction sẵn có `D:\w -> D:\ForIntern\WhisperChat-Ctere1` vẫn bị `require.resolve` của Node giải về đường dẫn thật `D:\ForIntern\WhisperChat-Ctere1`.
   - Khắc phục sạch (không sửa mã nguồn dự án, không cần quyền Administrator): truyền Gradle `--init-script` (lưu trong thư mục scratch ngoài repo) để trỏ `externalNativeBuild.cmake.buildStagingDirectory` của `:app` và các thư viện native sang đường dẫn ngắn `D:/c/<hash>` trong thời gian build (đã dọn thư mục tạm `D:\c` sau khi đóng gói xong APK).

### 2.3 Kết quả Build Debug APK (`x86_64`)

```powershell
$env:JAVA_HOME = "C:\Program Files\Java\jdk-17"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:Path"
cd android
.\gradlew.bat --init-script <scratch>/cmake-max-path.gradle assembleDebug -PreactNativeArchitectures=x86_64 --no-parallel --max-workers=1 "-Dorg.gradle.jvmargs=-Xmx2048m -XX:MaxMetaspaceSize=512m"
```

- **Exit code:** `0` (`BUILD SUCCESSFUL in 4m 6s`, 512 tasks)
- **Đường dẫn APK:** `android/app/build/outputs/apk/debug/app-debug.apk`
- **Kích thước:** `80,810,674 bytes` (**77.07 MB**)
- **Ghi chú:** Bản debug không nhúng `index.android.bundle` (tải qua Metro).

### 2.4 Kết quả Build Release APK (`arm64-v8a,x86_64`)

```powershell
$env:JAVA_HOME = "C:\Program Files\Java\jdk-17"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:Path"
cd android
.\gradlew.bat --init-script <scratch>/cmake-max-path.gradle assembleRelease "-PreactNativeArchitectures=arm64-v8a,x86_64" --no-parallel --max-workers=1 "-Dorg.gradle.jvmargs=-Xmx3072m -XX:MaxMetaspaceSize=512m"
```

- **Exit code:** `0` (`BUILD SUCCESSFUL in 11m 40s`, 653 tasks)
- **Đường dẫn APK:** `android/app/build/outputs/apk/release/app-release.apk`
- **Kích thước:** `63,678,719 bytes` (**60.73 MB**)
- **Kiến trúc nhúng (`aapt2 dump badging`):** `arm64-v8a`, `x86_64`
- **R8 mapping:** `android/app/build/outputs/mapping/release/mapping.txt` (`76,487,353 bytes`) — đã bật minify & obfuscation (`r8-map-id-...` xác nhận trong logcat).
- **Hermes bytecode:** `assets/index.android.bundle` (`5,258,384 bytes`), 8 byte đầu `c6 1f bc 03 c1 03 19 1f` (đúng magic header Hermes bytecode).

---

## 3. Kiểm tra Merged Release Manifest & Bảo mật APK

- **File kiểm tra:** `android/app/build/intermediates/merged_manifests/release/processReleaseManifest/AndroidManifest.xml`
- **Công cụ bổ sung:** `aapt2.exe dump badging` (exit `0`), `apksigner.bat verify --verbose --print-certs` (exit `0`)

| Hạng mục kiểm tra | Trạng thái | Chi tiết thực tế trong Merged Release Manifest / APK |
|---|---|---|
| `android:allowBackup="false"` | **ĐẠT** | `<application android:allowBackup="false" android:dataExtractionRules="@xml/data_extraction_rules" android:fullBackupContent="@xml/backup_rules" ...>` |
| Cấm Cleartext HTTP | **ĐẠT** | `android:usesCleartextTraffic="false"` và `android:networkSecurityConfig="@xml/network_security_config"` (`cleartextTrafficPermitted="false"` ở cả `<base-config>` và `<domain-config>`, không trust user CA, custom CA chỉ giới hạn cho domain gateway kèm 2 SPKI pin SHA-256). |
| `android:debuggable` | **ĐẠT** | Không xuất hiện trong merged release manifest và `aapt2 dump badging` không có `application-debuggable`. |
| Quyền `POST_NOTIFICATIONS` & FCM | **ĐẠT** | Có `android.permission.POST_NOTIFICATIONS`, `com.google.android.c2dm.permission.RECEIVE`, `ExpoFirebaseMessagingService`, `FirebaseMessagingService`, `FirebaseInitProvider`, `FirebaseInstanceIdReceiver`. |
| Component `exported` | **ĐẠT** | Chỉ 3 component có `android:exported="true"`: (1) `com.whisperchat.app.MainActivity` (duy nhất intent-filter `MAIN`/`LAUNCHER`, không deep link); (2) `com.google.firebase.iid.FirebaseInstanceIdReceiver` (được bảo vệ bởi `android:permission="com.google.android.c2dm.permission.SEND"`); (3) `androidx.profileinstaller.ProfileInstallReceiver` (được bảo vệ bởi `android:permission="android.permission.DUMP"`). Mọi service/receiver/provider/activity khác đều `exported="false"` (riêng `expo.modules.video.FullscreenPlayerActivity` không khai báo `exported` và không có intent-filter nên mặc định `false`). |
| Quyền tối thiểu (đối chiếu `manifest-checklist.md`) | **LƯU Ý** | Merged release manifest vẫn còn `android.permission.SYSTEM_ALERT_WINDOW` và `android.permission.RECORD_AUDIO` (từ template Android mặc định), cùng `android.permission.CAMERA` (merged từ `expo-image-picker`). Cần thêm `tools:node="remove"` trong plugin hardening nếu muốn loại bỏ hoàn toàn `SYSTEM_ALERT_WINDOW` và `RECORD_AUDIO` ở bản nộp cuối. |
| Chữ ký Release APK (`apksigner verify`) | **LƯU Ý** | Xác minh APK Signature Scheme v2 hợp lệ (`Verifies`), nhưng hiện vẫn ký bằng `CN=Android Debug` (`signingConfigs.debug` mặc định từ Expo template, đúng như ghi chú mục 5 `docs/security/manifest-checklist.md`). Trước khi phát hành/nộp bài cần ký bằng release keystore riêng ngoài repo. |

---

## 4. Chạy Stack Docker Compose & Kiểm tra Health qua HTTPS

> Stack hiện **vẫn đang chạy** (không chạy `docker compose down`) để owner thử trực tiếp trên điện thoại thật.

### 4.1 Lệnh thực thi & Exit Code

| Bước | Lệnh | Exit code | Kết quả tóm tắt |
|---|---|---|---|
| Build & khởi chạy stack | `docker compose up -d --build` | `0` | Build thành công `whisperchat-secure-gateway`; 3 container `db` (healthy), `gateway` (healthy), `proxy` (up, publish `0.0.0.0:8443->8443/tcp`) đang chạy. |
| Prisma migration | `docker compose run --rm gateway npm run migrate` | `0` | `2 migrations found in prisma/migrations`, `No pending migrations to apply.` |
| Kiểm tra trạng thái | `docker compose ps` | `0` | `db` (`5432/tcp` nội bộ), `gateway` (`3000/tcp` nội bộ), `proxy` (`0.0.0.0:8443->8443/tcp`). |
| Health qua HTTPS | `curl.exe -sS --noproxy "*" --ssl-no-revoke --cacert infra/public/ca.crt --resolve whisperchat.local:8443:127.0.0.1 https://whisperchat.local:8443/v1/health` | `0` | `{"status":"ready"}` |
| Xác nhận push flag | `docker compose exec -T gateway node -e "console.log('EXPO_PUSH_ENABLED=' + process.env.EXPO_PUSH_ENABLED)"` | `0` | `EXPO_PUSH_ENABLED=true` |

---

## 5. Kiểm thử trên Android Emulator (`Pixel_8_Pro`, `x86_64`, API 34)

### 5.1 Thử bản Debug APK (`app-debug.apk`)
- **Cài đặt:** `adb install -r android/app/build/outputs/apk/debug/app-debug.apk` → **Exit code `0`** (`Success`).
- **Chạy Metro + mở app:** `adb reverse tcp:8081 tcp:8081`, `adb shell am start -n com.whisperchat.app/.MainActivity` → **Exit code `0`**.
- **Quan sát thực tế (trung thực):** Màn hình đỏ `Unable to load script` do `network_security_config.xml` chặn toàn bộ cleartext HTTP (`W unknown:ReactNative: ... CLEARTEXT communication to 10.0.2.2 not permitted by network security policy`). Điều này đồng thời chứng minh chính sách cấm cleartext hoạt động ngay ở tầng hệ điều hành Android.

### 5.2 Thử bản Release APK (`app-release.apk`, nhúng sẵn Hermes bundle + `x86_64`)
- **Cài đặt & mở app:**
  - `adb install -r android/app/build/outputs/apk/release/app-release.apk` → **Exit code `0`** (`Success`).
  - `adb shell am start -n com.whisperchat.app/.MainActivity` → **Exit code `0`**.
- **Quyền thông báo runtime (`POST_NOTIFICATIONS`):** Hộp thoại hệ thống `"Allow WhisperChat to send you notifications?"` hiển thị ngay khi mở app → đã chọn **Allow**.
- **Chống chụp màn hình (`FLAG_SECURE` / `expo-screen-capture`):** Lệnh `adb shell screencap -p /sdcard/login_sc.png` tạo file `0 bytes`, xác nhận `FLAG_SECURE` hoạt động. Đã dùng lệnh framebuffer của emulator host (`adb emu screenrecord screenshot`) để lưu ảnh bằng chứng kiểm thử.
- **Đăng ký tài khoản thật qua app tới `https://10.0.2.2:8443`:**
  - Tài khoản thử nghiệm: tên `EmuSmoke`, email `emusmoke2911@whisperchat.local`.
  - Log `gateway-1` xác nhận chuỗi API thành công qua HTTPS + SPKI pinning từ emulator (`10.0.2.2:8443`):
    - `POST /v1/auth/challenge` → **`201`** (41 ms)
    - `POST /v1/auth/register` → **`201`** (314 ms)
    - `GET /v1/me` → **`200`** (14 ms)
    - `GET /v1/chats` → **`200`** (21 ms)
    - `GET /v1/sync?after=0&limit=100` → **`200`** (5 ms)
- **Cổng khóa sinh trắc học (S7 / H6):**
  - Ngay sau khi vào phiên đăng nhập, app hiển thị màn hình khóa `WhisperChat đã khóa` vì emulator chưa bật vân tay.
  - Đã thiết lập PIN + đăng ký vân tay ảo (`adb emu finger touch 1`), xác thực `BiometricPrompt` và mở thành công vào màn hình **Chats** (`Chưa có cuộc trò chuyện nào` + `Tin nhắn được mã hóa đầu-cuối`).
- **Ghi chú FCM trên Emulator:** `FirebaseMessaging` tự động khởi chạy (xác nhận cấu hình `google-services.json` đã tích hợp vào APK release), nhưng trả `Firebase Installations Service is unavailable` trên emulator chưa đăng nhập tài khoản Google; cần xác nhận nhận thông báo push thật trên điện thoại Android có Google Play Services & kết nối Internet.

### 5.3 Ảnh chụp màn hình đã lưu

| Màn hình | Đường dẫn | Kích thước |
|---|---|---|
| Login | `docs/plan/screens/login.png` | `417,486 bytes` |
| Cổng khóa sinh trắc học (khi chưa bật vân tay) | `docs/plan/screens/biometric-lock.png` | `167,651 bytes` |
| Chats (sau khi đăng ký & mở khóa sinh trắc) | `docs/plan/screens/chats.png` | `130,015 bytes` |

### 5.4 Log `adb logcat -d -s ReactNativeJS` (tối đa 200 dòng cuối — không chứa token/bí mật)

Tổng số dòng ghi nhận trong phiên chạy release APK: **3 dòng** (không có token, mật khẩu hay khóa bí mật):

```text
--------- beginning of main
11-29 23:10:30.911  5433  5493 I ReactNativeJS: Running "main"
11-29 23:10:30.913  5433  5493 W ReactNativeJS: SafeAreaView has been deprecated and will be removed in a future release. Please use 'react-native-safe-area-context' instead. See https://github.com/AppAndFlow/react-native-safe-area-context
```

*(Emulator và Metro đã được tắt gọn sau khi hoàn tất kiểm thử; chỉ giữ stack Docker Compose chạy nền.)*

---

## 6. Điện thoại thật (USB `adb reverse` — Realme RMX3370)

- **Ngày thực hiện:** 2026-11-30
- **Thiết bị:** `e56d016e` (`RMX3370`, Android 13, ABI `arm64-v8a`)
- **Chứng chỉ / SPKI pin:** Giữ nguyên hoàn toàn (`infra/public/ca.crt`, `infra/public/pins.json`), **không** tạo lại chứng chỉ vì server cert đã có SAN `127.0.0.1` và SPKI pin không đổi.

### 6.1 Đường dẫn 2 file APK Release

| Bản APK | Gateway host nhúng | Kiến trúc (ABI) | Đường dẫn | Kích thước |
|---|---|---|---|---|
| Emulator (sao lưu từ mục 2.4) | `10.0.2.2` | `arm64-v8a`, `x86_64` | `D:\ForIntern\apk\whisperchat-emulator-release.apk` | `63,678,719 bytes` (**60.73 MB**) |
| Điện thoại thật (USB reverse) | `127.0.0.1` | `arm64-v8a` | `D:\ForIntern\apk\whisperchat-phone-release.apk` | `40,802,008 bytes` (**38.91 MB**) |

### 6.2 Lệnh build APK cho điện thoại thật (không sửa `.env` hay mã nguồn)

Chạy trong **cùng một shell PowerShell** với `EXPO_PUBLIC_GATEWAY_HOST=127.0.0.1`, JDK 17 và Gradle `--init-script` (lưu ngoài repo) trỏ `externalNativeBuild.cmake.buildStagingDirectory` cho `:app` và các thư viện native sang `D:/c/<hash>` để tránh lỗi Windows `MAX_PATH`:

```powershell
$env:JAVA_HOME = "C:\Program Files\Java\jdk-17"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:Path"
$env:EXPO_PUBLIC_GATEWAY_HOST = "127.0.0.1"

# 1. Prebuild Android (không sửa .env, không chạy npm install)
npx expo prebuild --platform android --clean --no-install

# 2. Build Release APK chỉ cho arm64-v8a (cùng biến môi trường EXPO_PUBLIC_GATEWAY_HOST=127.0.0.1)
cd android
.\gradlew.bat --no-daemon --init-script <scratch>/cmake-max-path.gradle assembleRelease -PreactNativeArchitectures=arm64-v8a --no-parallel --max-workers=1 "-Dorg.gradle.jvmargs=-Xmx3072m -XX:MaxMetaspaceSize=512m"

# 3. Sao chép APK đầu ra
Copy-Item android\app\build\outputs\apk\release\app-release.apk D:\ForIntern\apk\whisperchat-phone-release.apk -Force
```

- **Kết quả xác nhận:**
  - `npx expo prebuild --platform android --clean --no-install`: **Exit code `0`**.
  - `android/app/src/main/res/xml/network_security_config.xml`: đã có `<domain includeSubdomains="false">127.0.0.1</domain>` cùng `cleartextTrafficPermitted="false"` và 2 SPKI pin SHA-256 hạn `2029-02-18`.
  - `gradlew.bat assembleRelease -PreactNativeArchitectures=arm64-v8a`: **Exit code `0`** (`BUILD SUCCESSFUL in 11m 47s`, 641 tasks). Đã dọn thư mục tạm `D:\c`.
  - Kiểm tra APK đầu ra (`aapt2 dump badging` & kiểm tra chuỗi trong `assets/index.android.bundle`): `package='com.whisperchat.app'`, `native-code: 'arm64-v8a'`, không có `application-debuggable`, Hermes magic `c61fbc03c103191f`, bundle chứa `127.0.0.1` và không còn `10.0.2.2`.

### 6.3 Lệnh `adb reverse`, cài đặt & mở ứng dụng trên điện thoại

> **Lưu ý quan trọng:** Lệnh `adb reverse` chỉ có hiệu lực cho phiên kết nối USB hiện tại — **phải chạy lại mỗi lần rút/cắm lại cáp USB, khởi động lại điện thoại hoặc khởi động lại ADB server**.

```powershell
# Bắt buộc chạy lại mỗi lần cắm lại cáp USB:
adb -s e56d016e reverse tcp:8443 tcp:8443

# Cài đặt APK release (bấm Chấp nhận / Cài đặt trên màn hình Realme khi ColorOS hỏi xác nhận USB):
adb -s e56d016e install -r D:\ForIntern\apk\whisperchat-phone-release.apk

# Mở ứng dụng:
adb -s e56d016e shell am start -n com.whisperchat.app/.MainActivity
```

### 6.4 Trạng thái kiểm thử thực tế (trung thực)

- **Docker stack & HTTPS Health:** Đã khởi chạy Docker Desktop (`db` healthy, `gateway` healthy, `proxy` publish `0.0.0.0:8443->8443/tcp`).
  - Từ host: `curl.exe -sS --noproxy "*" --ssl-no-revoke --cacert infra/public/ca.crt https://127.0.0.1:8443/v1/health` → `{"status":"ready"}` (**Exit code `0`**).
  - Từ điện thoại qua USB reverse: `adb -s e56d016e shell curl -skS https://127.0.0.1:8443/v1/health` → `{"status":"ready"}` (**Exit code `0`**); xác nhận trong log `proxy-1` (`User-Agent: curl/7.80.0`, TLS 1.3, `GET /v1/health` → `200`).
- **Tunnel USB `adb reverse`:** Đã thiết lập và xác nhận đang hoạt động (`UsbFfs tcp:8443 tcp:8443`), giữ ADB server và Docker Desktop sống qua terminal giữ mở (`Phone Bridge`).
- **Cài đặt APK trên Realme RMX3370:**
  - `adb -s e56d016e install -r D:\ForIntern\apk\whisperchat-phone-release.apk` → **`Performing Streamed Install` / `Success`** (**Exit code `0`**) sau khi xác nhận `继续安装` trên `InstallGuideActivity` và owner nhập mật khẩu màn hình khóa (`ConfirmLockPassword`).
- **Mở ứng dụng (`am start`):**
  - `adb -s e56d016e shell am start -W -n com.whisperchat.app/.MainActivity` → **`Status: ok`**, `LaunchState: COLD`, `TotalTime: 247ms` (**Exit code `0`**), tiến trình `com.whisperchat.app` đang chạy (PID `21680`), hiển thị hộp thoại xin quyền thông báo runtime (`GrantPermissionsActivity`) ngay khi mở, không có crash (`AndroidRuntime:E` / `PinFailureLogger` trống).
- **Request tới gateway từ app:** Hiện **chưa** có request từ app tới gateway vì app mới mở tới hộp thoại xin quyền thông báo / màn hình Đăng nhập và chờ owner thao tác đăng nhập/đăng ký trực tiếp trên điện thoại (đường truyền HTTPS từ điện thoại tới `127.0.0.1:8443` qua USB reverse đã được xác nhận thông suốt bằng `curl` ở trên).
- **Log `adb -s e56d016e logcat -d -s ReactNativeJS` (100 dòng cuối — không chứa token/bí mật):**

```text
--------- beginning of main
11-30 09:15:05.555 21680 24460 I ReactNativeJS: Running "main"
11-30 09:15:05.555 21680 24460 W ReactNativeJS: SafeAreaView has been deprecated and will be removed in a future release. Please use 'react-native-safe-area-context' instead. See https://github.com/AppAndFlow/react-native-safe-area-context
```
