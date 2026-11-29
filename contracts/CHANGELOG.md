# Contract changelog

## 1.2.0 — 2026-11-24

Thay đổi response (minor), owner duyệt ngày 24/11/2026.

- `GET /chats/{chatId}/roster` (`getChatRoster`, route của Quân): schema `Roster` thêm field **bắt buộc** `rosterRevision` = `$ref e2ee-envelope.schema.json#/$defs/rosterRevision`, tức `{membershipVersion, deviceVersions:[{userId, version}]}` — đúng dạng `header.rosterRevision` của envelope. `membershipVersion` bằng `membershipRevision` của chat; `deviceVersions` gồm một phần tử cho mỗi thành viên đang hoạt động, sắp xếp tăng dần theo `userId`, `version` = `User.deviceRosterVersion`. Route phải trả field này, lấy cùng snapshot với `devices`/`rosterHash`.
- Lý do: server (`checkExactRoster`, commit transaction) so `header.rosterRevision.deviceVersions` với `User.deviceRosterVersion`, nhưng bản 1.1.0 không trả giá trị này cho client, nên client không dựng được `rosterRevision` hợp lệ và không gửi được tin (client báo `ROSTER_REVISION_UNAVAILABLE`).
- Sửa lỗi schema có từ 1.0.0: `RosterDevice` là `allOf` của `DeviceBundle` (`additionalProperties: false`) với `{userId}`, nên mọi phần tử có `userId` đều bị schema từ chối — không roster thật nào hợp lệ. 1.2.0 viết rõ `RosterDevice` thành object đóng gồm đúng các field của `DeviceBundle` cộng `userId`; tập field và kiểu dữ liệu không đổi.
- Thêm fixture `roster.valid.json` và `roster.invalid-missing-revision.json`.
- Không đổi `e2ee-envelope.schema.json`, không đổi field nào khác. Client chưa cập nhật mà nhận thêm field này vẫn chạy được; client mới từ chối gửi nếu field thiếu hoặc sai dạng.

## 1.1.0 — 2026-11-24

Thay đổi tương thích ngược (minor), lead/owner duyệt ngày 24/11/2026.

- `GET /chats/{chatId}/messages/{messageId}`: response 200 là `oneOf` `StoredMessage` | `RecalledMessage` (mới). Tin đã thu hồi trả lệnh thu hồi đã ký `recallControl` (schema `recallControl` sẵn có) cùng `seq/createdAt/recalledAt`, không trả envelope. Lý do: máy nhận cần lệnh đã ký để verify chữ ký người gửi trước khi đánh dấu thu hồi (plan mục 5); bản 1.0.0 không có cách nào lấy lệnh này. Điều kiện truy cập không đổi (thành viên hiện tại, device trong audience, chưa ẩn, chưa hết hạn).
- Thêm `POST /chats/{chatId}/clear` (`clearChatForMe`) → 200 `ClearReceipt {clearedThroughSeq}`. Lý do: Amendment A1 (xóa toàn bộ cuộc trò chuyện phía mình) chưa có trong 1.0.0. Server ẩn mọi tin có seq ≤ seq hiện tại cho riêng user gọi.
- DB (migration `20261124000100_attachment_reserved_message_recall_control`): `Attachment.reservedMessageId` (UUID, không FK, có index) giữ messageId gắn lúc reserve upload; `Message.recallControl` (JSONB) lưu lệnh thu hồi đã verify.
- Không đổi field nào khác; `e2ee-envelope.schema.json` giữ nguyên.

## 1.0.0 — frozen-approved — 2026-11-16

- Đóng băng 53 REST operations trên 48 paths, error envelope và rate-limit metadata.
- Định nghĩa Socket.IO v1 cho websocket-only handshake, durable inbox cursor, presence và session lifecycle hints.
- Định nghĩa `wc-e2ee-v1`, recall control và binary attachment format `WCFILE1`.
- Thêm fixtures auth/direct/group/expiry/recall, gồm positive và negative examples.
- Định nghĩa 22 Prisma models cho account, device/session, social/group, immutable ciphertext, delivery, audit và limiter.
- Áp dụng điều kiện lead review: wrapped content key và roster hash cố định 32 byte; payload ciphertext tối đa 16.384 ký tự; envelope HTTP tối đa 256 KiB trước parse/verify; pending group invite dùng partial unique SQL index; xác nhận direct pair key unique.

Breaking changes sau freeze phải tăng contract version, cập nhật fixtures/tests và được lead + owner client/server duyệt.
