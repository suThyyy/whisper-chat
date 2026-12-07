# f) Node TLS MITM proxy vs SPKI pinning (REST + WSS + file)

| | |
|---|---|
| Task | T-03, T-21, T-22 |
| MASVS group | MASVS-NETWORK |
| Destructive | Không — cần `--demo-only` |
| Endpoint (contract v1.0.0) | `HTTPS REST /v1/*`, `WSS /socket.io`, `PUT /uploads/{id}, GET /attachments/{id}` |
| Trạng thái | `--self-test` hoàn thiện (Node TLS MITM proxy với CA giả + kiểm tra pin SPKI trong `whisperchat-emulator-release.apk`). Phần chạy trực tiếp trên emulator cần AVD và APK control không pin. |

## Prerequisites
- Không cài phần mềm ngoài (dùng Node TLS MITM proxy thuần tại `mitm-lab.mjs`), **không** cài CA giả vào Windows hay điện thoại thật.
- Để chạy đối chứng live trên emulator: cần AVD trên Android Emulator, APK release (`D:\ForIntern\apk\whisperchat-emulator-release.apk`) và bản control (không pin) trên emulator.

## Các bước
1. Dựng Node TLS MITM proxy (`mitm-lab.mjs`) sinh cặp khóa + CA giả lập ngay trong RAM.
2. Client không pin (bản đối chứng) tin CA giả đi qua proxy: REST + WSS thành công, proxy đọc được request/frame.
3. Client có pin SPKI (kể cả khi tin CA giả) đi qua proxy: REST, upload path và WSS đều thất bại (`Pin verification failed`), 0 request lọt qua proxy.
4. Client có pin kết nối trực tiếp tới gateway lab: REST + WSS thành công.
5. Kiểm tra cấu hình `network_security_config` biên dịch sẵn trong `D:\ForIntern\apk\whisperchat-emulator-release.apk`: `cleartextTrafficPermitted=false`, `<base-config>` chỉ tin `system` CA (không tin `user` CA), `<domain-config>` chứa đúng 2 SHA-256 SPKI pin từ `infra/public/pins.json`.

## Phần chưa chạy được trên APK thật (ghi nhận trung thực)
- Máy hiện không có AVD / system-image (`C:\Users\DELL\.android\avd` và `system-images` trống) và chưa có bản APK control không pin, nên chưa chạy được luồng bấm login/chat live trên APK qua proxy trên emulator (và tuyệt đối không thử trên điện thoại thật `e56d016e`).

## Expected result
Client không pin bị MITM đọc traffic REST và WSS; client có pin từ chối cả REST/file/WSS qua proxy MITM và kết nối thành công trực tiếp tới gateway.

## Machine assertions
- [ ] control (không pin): Node TLS MITM proxy ghi nhận plaintext REST và WSS frames
- [ ] pinned qua proxy: REST, upload và WSS đều fail với `Pin verification failed`, 0 request qua proxy thành công
- [ ] pinned trực tiếp tới gateway: REST + WSS pass
- [ ] APK release nhúng đúng `pin-set` SHA-256 và không trust `user` CA

## Chạy
```sh
node security-demo/f-mitm-pinning/run.js --self-test
node security-demo/f-mitm-pinning/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 --dry-run
```
Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa hiện thực.
