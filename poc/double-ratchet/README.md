# PoC Signal Double Ratchet (`poc/double-ratchet/`)

> **Cảnh báo phạm vi:** Đây là bản chứng minh khái niệm (Proof of Concept) độc lập, **CHƯA được kiểm toán (audit) bảo mật độc lập** và **CHƯA được tích hợp** vào ứng dụng hoặc server WhisperChat (`wc-e2ee-v1` dùng khóa tĩnh theo kiến trúc MVP). Không dùng nguyên trạng cho môi trường production.

## Mục tiêu

Minh họa cơ chế **Double Ratchet** theo đặc tả Signal (Perrin & Marlinspike, 2016) bằng JavaScript thuần và bộ thư viện `@noble/*` đã có sẵn trong repo (`@noble/curves` X25519, `@noble/hashes` HKDF-SHA256 / HMAC-SHA256, `@noble/ciphers` AES-256-GCM):

1. **DH Ratchet + Symmetric-key Ratchet:** Mỗi lượt đổi chiều gửi/nhận tạo cặp khóa X25519 mới, hòa vào Root Key (`KDF_RK`) để sinh Chain Key mới (`KDF_CK`).
2. **Xử lý tin sai thứ tự (`MKSKIPPED`):** Lưu tạm khóa tin bị bỏ qua trong giới hạn `MAX_SKIP` (mặc định `50`) và xóa ngay sau khi giải mã.
3. **Fail-closed nguyên tử:** Giải mã trên bản sao trạng thái tạm và chỉ commit khi tag AES-256-GCM (gắn `AD || header`) hợp lệ, nên mọi gói tin bị sửa header/tag/ciphertext đều bị từ chối và **không làm hỏng trạng thái** phiên hiện tại.

## Chạy kiểm thử

Từ thư mục gốc repo:

```powershell
node --test poc/double-ratchet/run-tests.mjs
```

5 bộ kiểm thử bắt buộc (Amendment A3):
1. Hội thoại 2 chiều nhiều lượt.
2. Tin đến sai thứ tự trong giới hạn `MAX_SKIP` (cùng epoch và qua ranh giới DH ratchet) và từ chối khi vượt `MAX_SKIP`.
3. **Forward secrecy:** Lộ trạng thái hiện tại sau khi đã nhận/xóa khóa cũ không giải mã được các tin đã gửi trước đó.
4. **Post-compromise security (PCS):** Sau khi lộ trạng thái, một vòng trao đổi DH ratchet mới giúp khôi phục tính bí mật cho các tin mới.
5. **Toàn vẹn nguyên tử:** Sửa `header.n`, `header.pn`, `header.dh`, `ciphertext`, `tag` hoặc `AD` đều bị từ chối và không làm hỏng trạng thái ratchet (các tin hợp lệ tiếp theo vẫn giải mã bình thường).
