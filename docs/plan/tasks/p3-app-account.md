# p3-app-account: app hồ sơ, tài khoản, duyệt thiết bị, cảnh báo môi trường
Đọc: contracts/openapi.yaml (worker p3-server đang thêm 1.5.0), docs/plan/tasks/p3-server.md (route avatar, security-events, định dạng approvalSignature), src/platform/security/, src/api/{authApi,devicesApi}.js, src/screens/{Profile,Account,Devices,Login}.js, src/App.js.
## Việc
1. Profile: sửa tên/giới thiệu; avatar (chọn ảnh, re-encode vuông tối đa 512px bằng expo-image-manipulator để bỏ EXIF, upload, xóa); hiện avatar trong Profile và danh sách bạn, tải kèm Bearer token.
2. Account: đổi mật khẩu (reauth), xóa tài khoản (nhập lại mật khẩu + xác nhận rõ; thành công thì xóa sạch khóa, token, outbox của UID đó).
3. Duyệt thiết bị: máy mới ở trạng thái pending hiện mã đối chiếu 12 chữ số tính từ bundle khóa công khai; máy cũ (màn Devices) hiện cùng mã tính từ bundle server trả về, người dùng phải xác nhận hai mã khớp rồi mới reauth + ký duyệt (chống server tráo khóa). Máy mới có nút "Thử đăng nhập lại", giữ nguyên khóa đã tạo.
4. Phát hiện root/emulator: src/platform/integrity/ dùng expo-device (isRootedExperimentalAsync, isDevice): banner cảnh báo + POST /security-events, KHÔNG chặn app, lỗi thì bỏ qua.
5. Test tests/client/p3-account-*.test.js; đối chiếu server/test/fixtures/device-approval.vector.json và hoàn tất it.todo vector trong tests/client/auth-signing.test.js.
## ĐƯỢC sửa
src/App.js, src/api/{authApi,authSessionClient,devicesApi,profileApi}.js, src/platform/**, src/contexts/{AuthenticatedUserContext,BiometricLockContext}.js, src/screens/{Profile,Account,Devices,Login,SignUp,Settings,Friends,LockScreen}.js, src/components/Avatar*.js, tests/client/p3-account-*, tests/client/auth-*.
## Xong khi
npx jest --runInBand tests/client exit 0 (trừ lỗi đang làm dở của worker khác, ghi rõ); eslint file của bạn 0 lỗi.

## Luật chung
- Repo D:\ForIntern\WhisperChat-Ctere1, nhánh feat/final-p3, DÙNG CHUNG với 3 worker khác (p3-server, p3-app-account, p3-app-chat, p3-demos). CHỈ sửa file trong ĐƯỢC sửa; lỗi ở file người khác thì ghi vào báo cáo. Thiếu gì thì ask.
- Lệnh chạy FOREGROUND, có timeout; KHÔNG kết thúc lượt khi lệnh còn chạy nền. Chỉ kết thúc bằng worker_done (kèm lệnh + exit code) hoặc ask.
- KHÔNG npm ci/install, không thêm dependency (expo-camera, expo-device, qrcode-generator đã cài). KHÔNG git commit/push/branch/checkout/stash/reset/clean. KHÔNG docker prune, compose down -v, xóa image/volume.
- Container Postgres test: tên riêng wc-<task>, --rm --tmpfs, cổng riêng, dừng khi xong. Không đụng dữ liệu DB demo trừ khi spec nói rõ.
- KHÔNG ghi Claude/AI/agent là tác giả hay co-author. Không log/in mật khẩu, khóa, token, plaintext. Lỗi xác thực trả thông báo chung, fail-closed. Comment ít.
- Không làm yếu hay xóa test/kiểm tra bảo mật để cho xanh. Báo trung thực phần test thật, phần chưa chạy, phần cắt.
