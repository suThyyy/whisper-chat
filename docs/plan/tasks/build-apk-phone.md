# build-apk-phone — APK release cho điện thoại thật qua USB (antigravity)

Repo: D:\ForIntern\WhisperChat-Ctere1, nhánh main (KHÔNG commit/đổi nhánh). Đọc docs/plan/apk-build-report.md (cách build lần trước: JDK 17, init-script CMake ngắn cho MAX_PATH).

Bối cảnh: APK hiện tại gọi gateway ở 10.0.2.2 (chỉ emulator). Điện thoại thật (adb serial e56d016e, Realme RMX3370) sẽ đi qua USB bằng `adb reverse` tới 127.0.0.1:8443 — cert server đã có SAN 127.0.0.1 và pin SPKI không đổi, nên KHÔNG tạo lại chứng chỉ.

## Việc
1. Sao lưu APK emulator: copy android/app/build/outputs/apk/release/app-release.apk → D:\ForIntern\apk\whisperchat-emulator-release.apk (tạo thư mục nếu chưa có).
2. Trong cùng shell đặt biến môi trường `EXPO_PUBLIC_GATEWAY_HOST=127.0.0.1` (KHÔNG sửa .env), chạy `npx expo prebuild --platform android --clean`, kiểm android/app/src/main/res/xml/network_security_config.xml có domain 127.0.0.1, rồi `gradlew.bat assembleRelease -PreactNativeArchitectures=arm64-v8a` (cùng env). Copy kết quả → D:\ForIntern\apk\whisperchat-phone-release.apk.
3. Docker stack phải đang chạy (`docker compose ps`; nếu không thì `docker compose up -d`). Health HTTPS OK.
4. `adb -s e56d016e reverse tcp:8443 tcp:8443`; `adb -s e56d016e install -r D:\ForIntern\apk\whisperchat-phone-release.apk`; mở app `adb -s e56d016e shell am start -n com.whisperchat.app/.MainActivity`.
5. Kiểm: `adb -s e56d016e shell curl` không có thì bỏ qua; xem `docker compose logs --tail 50 proxy gateway` khi owner thao tác; `adb -s e56d016e logcat -d -s ReactNativeJS` 100 dòng cuối (không in token). Báo lại: app mở được, có request tới gateway hay chưa.
6. Ghi thêm mục "Điện thoại thật" vào docs/plan/apk-build-report.md: lệnh, đường dẫn 2 APK, lệnh adb reverse (phải chạy lại mỗi lần cắm lại cáp).

## Luật chung
- Lệnh foreground, timeout tối đa 25 phút cho build; KHÔNG kết thúc lượt khi lệnh còn chạy nền; chỉ kết thúc bằng worker_done hoặc ask.
- KHÔNG sửa src/, server/, app.config.js, .env, infra/. KHÔNG npm ci, KHÔNG docker prune/down -v. KHÔNG git commit/push/branch/checkout/stash.
- Không in bí mật vào báo cáo. Báo cáo trung thực.
