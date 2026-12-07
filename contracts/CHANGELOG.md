# Contract changelog

## 1.5.0 — 2026-12-07

Thay đổi chỉ thêm (minor), owner duyệt ngày 2026-12-07. Không làm gãy các route, field hay phân quyền của 1.4.0.

- `Device` schema (trả về bởi `GET /devices` và `POST /devices/{deviceId}/approve`) thêm trường tùy chọn `bundle` (`DeviceBundle`), chỉ trả cho thiết bị của chính người gọi để thiết bị duyệt kiểm tra `bundleSignature`, tính mã đối chiếu 30 chữ số (`whisperchat/device-compare/v1`) và ký `approvalSignature` (`whisperchat/device-approval/v1`).
- Thêm vector ký dùng chung `server/test/fixtures/device-approval.vector.json`.
- Thêm 3 route ảnh đại diện (lưu ý: **avatar KHÔNG E2EE**, lưu trên volume của gateway với tên tệp ngẫu nhiên):
  - `PUT /me/avatar` (`uploadMyAvatar`, `10/1h/uid`): Bearer auth, body nhị phân `image/jpeg` hoặc `image/png`, tối đa 512 KiB (`524288` byte), kiểm tra magic bytes tương ứng MIME, trả `204` (`413` nếu vượt cap, `400` nếu sai MIME/magic).
  - `DELETE /me/avatar` (`deleteMyAvatar`, `10/1h/uid`): Bearer auth, idempotent, trả `204` kể cả khi chưa có avatar.
  - `GET /users/{userId}/avatar` (`getUserAvatar`, `60/60s/uid`): Bearer auth, trả `200` kèm ảnh + `X-Content-Type-Options: nosniff` + `Cache-Control: private` chỉ cho chính mình, bạn bè `accepted` (không block), hoặc thành viên chung cuộc trò chuyện còn hoạt động; mọi trường hợp khác hoặc chưa có avatar trả `404`.
- Thêm `POST /security-events` (`reportSecurityEvent`, `5/1h/device`): Bearer auth, body đóng `{kind: "rooted" | "emulator"}`, ghi `AuditEvent`, trả `204` (`429` nếu vượt giới hạn).
- DB (migration mới chỉ thêm cột trên `"User"`): `"User"."avatarObjectKey"` (`VARCHAR(128)`) và `"User"."avatarMime"` (`VARCHAR(32)`).
- Thêm fixtures hợp lệ và không hợp lệ cho `Device` kèm `bundle`, `DeviceApprovalRequest`, `ProfilePatch`, và `SecurityEventRequest`; khai báo trong `tests/contracts/fixture-map.json` và `tests/contracts/expected-endpoints.json`.
- Không đổi `e2ee-envelope.schema.json`.

## 1.4.0 — 2026-11-29

Thay đổi response (minor), owner duyệt ngày 29/11/2026.

- Thêm schema `MeProfile`: gồm đầy đủ 4 field của `UserProfile` (`id`, `displayName`, `about`, `createdAt`) cộng thêm field bắt buộc `globalRole` (`enum: [user, admin]`).
- `GET /me` (`getMe`) và `PATCH /me` (`updateMe`) trả về `MeProfile`.
- Lý do: ứng dụng cần biết `globalRole` của chính người dùng đang đăng nhập để hiển thị lối vào màn Admin trong Settings; server vẫn luôn kiểm tra quyền admin trực tiếp từ DB (`User.globalRole`) trên mọi route `/admin/*`, không tin trạng thái client hay JWT claim.
- `UserProfile` (dùng cho người khác ở `/users`, `/friends`, `/friend-requests`, `/blocks`) giữ nguyên 4 field của 1.0.0, không lộ vai trò của người khác.
- Thêm fixtures `me-profile.valid.json` và `me-profile.invalid-missing-role.json`, khai báo trong `tests/contracts/fixture-map.json`.
- Không đổi `e2ee-envelope.schema.json`, không đổi Prisma schema.

## 1.3.0 — 2026-11-29

Thay đổi chỉ thêm (minor), owner duyệt ngày 29/11/2026. Không đổi route, field hay phân quyền của bản 1.2.0.

- Thêm 4 route đọc, cùng nhóm Friends/Groups, `bearerAuth`, có `x-rate-limit`. Lý do: màn Friends và ChatInfo cần danh sách mà 1.2.0 không có đường lấy (người nhận không biết `requestId` để accept/reject; không có danh sách thành viên kèm vai trò).
  - `GET /friend-requests?direction=incoming|outgoing` (`listFriendRequests`, mặc định `incoming`) → `FriendRequestList {items: FriendRequestEntry[]}`; `FriendRequestEntry` = `FriendRequest` + `user: UserProfile` (bên còn lại: người gửi với `incoming`, người nhận với `outgoing`). Chỉ trả request `pending` của chính người gọi, mới nhất trước, tối đa 100.
  - `GET /blocks` (`listBlocks`) → `BlockList {items: UserProfile[]}`: người dùng mà người gọi đã chặn, tối đa 200. Không có API cho bên bị chặn biết mình bị chặn.
  - `GET /group-invites` (`listGroupInvites`) → `GroupInviteList {items: GroupInviteEntry[]}`; `GroupInviteEntry` = `GroupInvite` + `chatName` (string|null) + `inviterName`. Chỉ lời mời `pending`, chưa hết hạn, gửi tới người gọi, tối đa 100.
  - `GET /groups/{chatId}/members` (`listGroupMembers`) → `GroupMembers {chatId, myRole, members: GroupMemberEntry[]}`; `GroupMemberEntry {userId, displayName, role, joinedAt}`; `myRole` là vai trò của người gọi. Chỉ thành viên đang hoạt động của group còn tồn tại gọi được; id lạ, direct chat, người ngoài, người đã rời/bị kick và group đã giải tán đều trả 404 giống nhau.
- Không route nào trả email hay trường nhạy cảm; `UserProfile` giữ nguyên bốn field của 1.0.0.
- Thêm fixtures `friend-requests-list.valid.json`, `group-invites-list.valid.json`, `group-members.valid.json`, `group-members.invalid-role.json` và khai báo trong `tests/contracts/fixture-map.json`.
- Không đổi `e2ee-envelope.schema.json`, không đổi Prisma schema.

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
