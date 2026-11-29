# b) IDOR & RBAC: truy cập trái phép tài nguyên người khác và `/admin/*` (Q4)

| | |
|---|---|
| Task | T-10, T-13, T-15, T-21 (Q4) |
| MASVS group | MASVS-AUTH; backend ASVS V4 (access control) |
| Destructive | Không — cần `--demo-only` (hoặc `--self-test` in-process) |
| Endpoint (contract v1.3.0) | `GET /chats/{chatId}/roster`, `GET /chats/{chatId}/messages`, `GET /chats/{chatId}/messages/{messageId}`, `GET /attachments/{attachmentId}`, `GET /groups/{chatId}/members`, `GET /admin/audit` |
| Trạng thái | Hoàn chỉnh `--self-test` (in-process access + messaging + files slices) và `--demo-only` (gọi HTTPS gateway qua guard). |

## Giải thích nhanh cho người demo (Q4)

- Chứng minh cơ chế **S8 (RBAC & Access Control)**:
  1. Người ngoài cuộc trò chuyện (Chi / user C) dù biết chính xác `chatId`, `messageId`, `attachmentId` của An–Bình vẫn luôn nhận **`404 NOT_FOUND`** — giống hệt ID không tồn tại để chống dò quét (enumeration) và tuyệt đối không lộ `envelope`/`ciphertext`/dữ liệu tệp.
  2. Trong nhóm, phân quyền vai trò (`owner`/`admin`/`member`) được kiểm ở **server**: `member` gọi đổi tên hoặc kick bị từ chối **`403 FORBIDDEN`**; sau khi bị kick, user lập tức nhận **`404`** khi đọc roster/history.
  3. User thường gọi `/v1/admin/audit` bị từ chối **`403 FORBIDDEN`** (nếu route admin đã đăng ký; nếu chưa bật sẽ ghi rõ `SKIP`).

## Prerequisites

- **Chế độ `--self-test`:** chỉ cần Node ≥ 20 (có `server/node_modules/tsx`), không cần Docker/DB.
- **Chế độ `--demo-only`:** gateway HTTPS đang chạy trong allowlist, truyền `WC_DEMO_TOKEN_C` (access JWT của user C) và `--chat-id=<chatAB>` (tùy chọn `--message-id`, `--attachment-id`).

## Các bước

1. Tạo chat 1-1 giữa A và B, gửi 1 tin E2EE và 1 tệp mã hóa `WCFILE1`; xác nhận B tải bình thường (`200`).
2. User C gọi `GET /chats/{chatAB}/roster` → `404 NOT_FOUND` giống hệt ID giả (`ghostId`).
3. User C gọi `GET /chats/{chatAB}/messages` và `GET /chats/{chatAB}/messages/{messageId}` → `404`, không lộ ciphertext.
4. User C gọi `GET /attachments/{attachmentId}` → `404`, không lộ tệp.
5. Kiểm tra RBAC nhóm: người ngoài → `404`; `member` đổi tên/kick → `403`; thành viên đã bị kick đọc roster/messages → `404`.
6. User thường gọi `GET /v1/admin/audit` → `403` (hoặc ghi rõ `SKIP` nếu route admin chưa bật trên gateway).

## Chạy

### 1. Chế độ `--self-test` (in-process)

```sh
node security-demo/b-idor/run.js --self-test
```

### 2. Chế độ `--demo-only` (gateway thật qua guard)

```sh
# Dry-run: kiểm tra guard và in kế hoạch
node security-demo/b-idor/run.js --demo-only --base-url=https://whisperchat.lan:8443/v1 --dry-run

# Chạy live
NODE_EXTRA_CA_CERTS=infra/public/ca.crt WC_DEMO_TOKEN_C=<jwt-chi> node security-demo/b-idor/run.js \
  --demo-only --base-url=https://whisperchat.lan:8443/v1 \
  --chat-id=<chat-ab-uuid> --message-id=<msg-uuid> --attachment-id=<att-uuid>
```

Exit code: `0` pass · `1` assertion fail · `2` guard/setup · `3` chưa đủ tham số live.

## Expected result

- Ở `--self-test`: toàn bộ assertion in `[PASS]` (riêng `/v1/admin/audit` là `[PASS]` `403` khi route admin có mặt, hoặc `[SKIP]` ghi rõ khi chưa bật), JSON tổng kết `"pass":true`, exit code `0`.
- Không có bất kỳ response nào của user C chứa `envelope` hoặc `ciphertext`.

## Machine assertions

- [x] không response nào trả về `envelope` hay `ciphertext` cho user C (`--self-test`)
- [x] `404 NOT_FOUND` cho ID ngoại lai, không phân biệt "không tồn tại" và "không có quyền" (`--self-test`)
- [x] `member` đổi tên/kick nhận `403`, thành viên bị kick nhận `404` (`--self-test`)
- [x] user thường gọi `/v1/admin/audit` nhận `403` (hoặc ghi rõ `SKIP` nếu chưa có route) (`--self-test`)

## Reset / cleanup

- Chế độ `--self-test` chạy in-memory và tự xóa thư mục tệp tạm khi kết thúc.
- Chế độ `--demo-only`: xem `security-demo/README.md` mục Reset. Report chỉ ghi `requestId` và kết quả đã redact; không ghi password/token/key.
