# build-apk — build APK có FCM, chạy stack, thử trên emulator (antigravity)

Repo: D:\ForIntern\WhisperChat-Ctere1, nhánh main (KHÔNG commit, KHÔNG đổi nhánh). google-services.json đã ở gốc repo (gitignored); .env có EXPO_PUBLIC_EAS_PROJECT_ID; server/.env có EXPO_PUSH_ENABLED=true; FCM V1 key đã nạp vào Expo. Đọc docs/BUILD-ANDROID.md, server/README.md, docs/plan/p2-stack-smoke.md, docs/security/manifest-checklist.md.

## Việc
1. `npx expo config --type public --json` xác nhận android.googleServicesFile và extra.eas.projectId có mặt.
2. `npx expo prebuild --platform android --clean` rồi build: debug x86_64 cho emulator (`gradlew.bat assembleDebug -PreactNativeArchitectures=x86_64`) và release (`gradlew.bat assembleRelease -PreactNativeArchitectures=arm64-v8a,x86_64`). Nếu lỗi MAX_PATH thì theo mục 2.2 docs/BUILD-ANDROID.md; không sửa code nguồn.
3. Kiểm merged manifest bản release (android/app/build/intermediates/merged_manifests/release/... hoặc `aapt dump`): allowBackup=false, không cleartext, exported đúng, có quyền POST_NOTIFICATIONS. Ghi kết quả.
4. Chạy stack: `docker compose up -d --build gateway` (+ db, proxy), `docker compose run --rm gateway npm run migrate`, health qua HTTPS.
5. Emulator (nếu có AVD x86_64): cài APK debug, mở app, chụp màn hình Login; nếu được thì đăng ký 1 tài khoản qua app tới https://10.0.2.2:8443 và chụp màn hình Chats. adb logcat -s ReactNativeJS lưu 200 dòng cuối (không chứa token).
6. Ghi tất cả (lệnh, exit code, đường dẫn APK, kích thước, ảnh chụp) vào docs/plan/apk-build-report.md. Để stack chạy (không compose down) để owner thử trên điện thoại.

## ĐƯỢC sửa
android/ (sinh tự động), docs/plan/apk-build-report.md, ảnh chụp trong docs/plan/screens/. KHÔNG sửa src/, server/, contracts/, app.config.js, package.json.

## Luật chung
- Lệnh foreground, timeout tối đa 25 phút cho build; KHÔNG kết thúc lượt khi lệnh còn chạy nền; chỉ kết thúc bằng worker_done hoặc ask.
- KHÔNG npm ci/install, KHÔNG docker prune/xóa image/volume. KHÔNG git commit/push/branch/checkout/stash.
- Không in bí mật (google-services.json, khóa, token, mật khẩu DB) vào báo cáo.
- Báo cáo trung thực.
