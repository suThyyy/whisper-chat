# Hướng dẫn chạy WhisperChat Secure

Cần điện thoại Android 64-bit. Chọn một trong hai cách.

## Cách 1: chỉ cài app, dùng chung server của Thy

1. Máy Thy: mở Docker Desktop, bật **Mobile hotspot** (Cài đặt Windows > Network & internet).
2. Điện thoại: bắt Wi-Fi hotspot đó. Nếu máy báo "không có Internet", chọn vẫn giữ kết nối. Tắt 4G/5G nếu app không kết nối được.
3. Cài `whisperchat-hotspot.apk`, cho phép cài từ nguồn không xác định.
4. Mở app, đăng ký tài khoản (mật khẩu từ 12 ký tự), tìm nhau rồi kết bạn và chat.

Mọi người phải ở cùng một chỗ vì app chỉ kết nối qua hotspot này.

## Cách 2: tự chạy server trên máy mình (Windows)

Cần cài sẵn: Git, Docker Desktop.

1. Tải code: `git clone https://github.com/suThyyy/whisper-chat.git` (đã có thì `git pull`).
2. Chép `server.key` vào `whisper-chat\infra\secrets\` (chưa có thư mục `secrets` thì tạo).
3. Mở Docker Desktop, đợi nó chạy xong.
4. Mở PowerShell trong thư mục `whisper-chat` rồi chạy:

   ```powershell
   powershell -ExecutionPolicy Bypass -File infra\scripts\Start-TeamServer.ps1
   ```

   Lần đầu mất vài phút. Xong sẽ hiện `Server is running`.
5. Kết nối điện thoại:
   - **Không cáp:** bật Mobile hotspot trên laptop, điện thoại bắt Wi-Fi đó, cài `whisperchat-hotspot.apk`.
   - **Cáp USB:** bật USB debugging, cài `whisperchat-usb.apk`, chạy `adb reverse tcp:8443 tcp:8443` mỗi lần cắm lại cáp.

Server mỗi người có dữ liệu riêng: tài khoản trên máy Thy không dùng được ở máy khác, và ngược lại. Muốn chat với nhau thì phải cùng dùng một server.

Đã từng chạy `Initialize-DevSecrets.ps1` thì chứng chỉ trên máy đã khác. Hãy clone lại vào thư mục mới và dừng server cũ trước (`docker compose down` trong thư mục cũ). Nếu bước 4 báo lỗi mật khẩu database thì database cũ vẫn còn; hỏi Thy trước khi xóa.

## Chạy test

```powershell
npm ci
npm test
cd server
npm ci
npm test
```

## Lưu ý

- `server.key` là khóa bí mật của server. Chỉ gửi riêng trong nhóm, không đưa lên GitHub hay nhóm chung.
- Không chạy `Initialize-DevSecrets.ps1 -Force`: lệnh này đổi khóa, các APK đang có sẽ không kết nối được nữa.
- App không kết nối được qua hotspot: kiểm tra laptop có IP `192.168.137.1` (`ipconfig`) và tường lửa Windows cho phép Docker.
