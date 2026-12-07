# KE Kit 1.1.0

Date: 2026-12-07

Production được hỗ trợ trên **Claude Code** với guard. Codex chưa hỗ trợ profile
production (chỉ dùng cho test). Bản này gồm toàn bộ 1.1.0-rc.1
([release notes](RELEASE-1.1.0-rc.1.md)) cộng phần khôi phục và migrate.

## Mới so với 1.1.0-rc.1

- **`app:restore`:** đưa một snapshot về **preview** của App (không bao giờ tự
  deploy). Cần phiếu `app.restore`; phiếu tự chụp checkpoint trước khi restore.
  `--dry-run` in kế hoạch, không ghi. Từ chối khi preview đang có thay đổi chưa
  deploy hoặc khi có mục bị chặn (ví dụ đổi kiểu field). Field thừa được giữ,
  chỉ xóa khi có `--allow-field-delete` (production cần mức quyền delete). Đọc
  lại sau mỗi phần, dừng ở lỗi đầu tiên, không retry ghi.
- **Snapshot JS/CSS:** snapshot tải nội dung file customization (so bằng sha256)
  để restore được.
- **`app:migrate-plan`:** từ snapshot App dev + file mapping (App, user, nhóm,
  tổ chức) tạo bản mong muốn cho App production cùng `migrate-plan.md` (diff các
  thay đổi sẽ áp, rủi ro). Thiếu mapping thì chặn, không ghi gì.
- **Runbook production 10 bước:** `skills/ke-engineer-leba/references/production-change-runbook.md`,
  mỗi bước một lệnh, có rollback khi chưa và đã deploy.
- **Router:** yêu cầu migrate / restore / rollback production chuyển cho LeBa.

## Bằng chứng nghiệm thu

- Offline: `npm test`, `node scripts/validate-kit.mjs`,
  `node scripts/sync-claude-skills.mjs --check` pass.
- Drill live trên tenant test (2026-12-07), App production mô phỏng mới tạo:
  migrate App dev (19 field gồm bảng con, lookup, nhóm; view, report, quyền,
  JS/CSS) sang App rỗng → restore vào preview → deploy → thêm một view → deploy →
  rollback bằng restore từ snapshot → deploy → diff với snapshot: không khác
  biệt (trừ plug-in, làm tay). Audit chain nguyên vẹn.
- Drill tìm ra và đã sửa: so thứ tự mapping lookup, ID view/report do Kintone
  cấp lại, timestamp `app.json`, chiều diff của migrate-plan, đường dẫn tương đối
  khi chạy qua `npm --prefix`. Restore dừng an toàn (chưa deploy) ở cả hai lần lỗi.

## Nâng cấp

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.1.0 upgrade --dry-run
npx github:jvmap1710/KintoneExpert-BSS#v1.1.0 upgrade
```

- Chạy upgrade KHÔNG kèm `--skip-deps` để cài `@kintone/mcp-server` 1.12.0.
- Từ bản cũ hơn rc.1: xem phần nâng cấp trong release notes 1.1.0-rc.1.
- Shell không tương tác (CI, script) phải thêm `--yes`.

## Giới hạn đã biết

- Plug-in và icon dạng file không được restore: làm tay.
- Restore không cảnh báo riêng từng view/report sẽ bị bỏ: xem `app:diff --to preview` trước khi deploy.
- Đăng nhập bằng password không dùng được khi tài khoản bật 2FA (dùng tài khoản
  tích hợp không 2FA hoặc API token).
- Cắt bớt đuôi audit log chưa được phát hiện (chỉ phát hiện sửa/xóa giữa chuỗi).
- Hook chỉ chặn tool MCP và trình duyệt. Lệnh shell tự viết (ví dụ curl gọi thẳng
  REST) không đi qua hook: dùng tài khoản tích hợp có quyền tối thiểu trên production.
- Codex không hỗ trợ profile production (không có hook PreToolUse): chỉ dùng profile test.
