# p2-me-profile — contract 1.4.0: GET /me trả MeProfile có globalRole (antigravity)

Owner đã duyệt. Repo: D:\ForIntern\WhisperChat-Ctere1 (nhánh feat/extras-p2). Một worker khác đang sửa docs/handover/ — không đụng.

## Việc
1. contracts/openapi.yaml: thêm schema `MeProfile` = các trường của UserProfile + `globalRole` (enum user|admin, bắt buộc); GET /me (và PATCH /me nếu trả profile) dùng MeProfile. `UserProfile` (dùng cho người khác) GIỮ NGUYÊN, không lộ vai trò. info.version 1.4.0. contracts/CHANGELOG.md mục 1.4.0 ngày 2026-11-29: lý do (app cần biết để hiện lối vào màn Admin; server vẫn kiểm quyền admin từ DB). Thêm fixture me-profile.valid.json (+ invalid thiếu globalRole) và map trong tests/contracts/fixture-map.json.
2. server/src/users/ (route GET /me): trả globalRole đọc từ DB.
3. App: nơi đọc user.globalRole (src/contexts/AuthenticatedUserContext.js / Settings.js) dùng giá trị từ GET /me; bỏ ghi chú "server chưa trả globalRole" nếu có.
4. Test: server test cho GET /me có globalRole (user và admin); `npx jest --runInBand tests/contracts` exit 0; jest test app Admin hiện với admin.

## ĐƯỢC sửa
contracts/openapi.yaml, contracts/CHANGELOG.md, contracts/fixtures/me-profile.*, tests/contracts/fixture-map.json, server/src/users/, server/test/p2-*.test.ts hoặc test mới server/test/me-profile.test.ts, src/contexts/AuthenticatedUserContext.js, src/screens/Settings.js, tests/client/p2-*.

## Xong khi
`npx jest --runInBand tests/contracts tests/client` exit 0; `cd server && npm test && npm run lint && npm run build` exit 0; `npm run lint` exit 0.

## Luật chung
- Lệnh foreground, timeout ≤5 phút; KHÔNG kết thúc lượt khi lệnh còn chạy nền; chỉ kết thúc bằng worker_done hoặc ask.
- KHÔNG npm ci/install, không thêm dependency. KHÔNG git commit/push/branch/checkout/stash.
- KHÔNG ghi Claude/AI/agent là tác giả/co-author. Comment ít. Báo cáo trung thực.
