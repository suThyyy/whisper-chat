# Kết quả chạy thử trên điện thoại thật (07–08/12/2026)

Máy: Realme RMX3370, APK ký bằng khóa release, gateway Docker qua `adb reverse tcp:8443 tcp:8443`. Phía bên kia là `scripts/virtual-peer.mjs`, dùng đúng `src/security` và API thật.

| Kịch bản | Kết quả | Bằng chứng |
|---|---|---|
| B1 nhắn 1-1 hai chiều, realtime | Đạt | Hai bên giải mã đúng |
| B2 DB chỉ có bản mã | Đạt | Tìm nội dung tin trong cột envelope: 0 dòng |
| B6 nhóm, kick | Đạt | Sau khi bị xóa: roster, đọc và gửi đều 404 |
| B7 ảnh | Đạt | Nhận và hiện ảnh; ảnh gửi từ máy không còn EXIF/GPS; file trên server bắt đầu bằng WCFILE1, không chứa chuỗi EXIF gốc |
| B8 thu hồi, tự hủy | Đạt | Thu hồi hai chiều; tin 70 giây biến mất ở cả app và server |
| B9 tìm kiếm cục bộ | Đạt | Phân trang trên 50 tin: chưa thử trên máy |
| B10 mã an toàn | Một phần | Phần số đối chiếu được trùng khớp; chưa quét QR giữa hai điện thoại |
| Q3 push | Một phần | App ở nền: tới ngay, nội dung chung. Vuốt tắt trên ColorOS bị coi là buộc dừng nên không tới khi chưa bật tự khởi chạy |
| Đổi mật khẩu | Đạt | Thử trên tài khoản test |
| Đổi avatar | Đạt sau khi sửa | Ảnh 3000×2000, cắt rồi tải lên: `PUT /v1/me/avatar` trả 204 |
| Thành viên mới trong nhóm | Đạt | Chặn gửi cho tới khi xác nhận. Người bị xóa rồi vào lại ngay từng không bị hỏi; đã sửa, có test |
| H6 khóa sinh trắc | Đạt | Hủy thì không hiện nội dung |
| Demo f MITM, app thật | Đạt với REST | CA giả: từ chối. Chứng chỉ do chính CA của nhóm ký nhưng khác khóa: app vẫn từ chối, curl không pin thì bị đọc request. Chưa thử riêng WSS |
| Demo g dữ liệu trên máy (run-as, bản QA) | Đạt sau khi sửa | Không có tin canary dạng rõ; ảnh đã giải mã không còn trên đĩa. Không mô phỏng kẻ tấn công có quyền root |

Chưa thử trên máy thật: duyệt thiết bị mới, xóa tài khoản, PDF, demo qua hotspot.

Lỗi tìm ra khi thử thật và đã sửa: ảnh đã giải mã nằm dạng rõ trong cache, ảnh tải xong không hiện, hai nút gửi, chat 1-1 không hiện tên, dòng thành viên bị vỡ, thiếu nút mời thêm thành viên, chữ mờ khi máy bật chế độ tối, bàn phím che ô mật khẩu, tin nhóm không hiện tên người gửi, avatar không tải lên được.

Bản `whisperchat-qa.apk` cho phép chụp màn hình và đọc dữ liệu app. Không dùng để demo.
