# KE Kit 1.1.0-rc.1

Date: 2026-12-06

Release candidate: hỗ trợ production trên **Claude Code** với guard. Codex chưa
hỗ trợ profile production (chỉ dùng cho test).

## Điểm chính

- **Profile môi trường (Option B):** một `.env`, mỗi môi trường một khối
  `KE_ENV_<TÊN>_*`; `node scripts/env-sync.mjs` đăng ký mỗi profile một MCP
  server `kintone-<tên>`. Khởi động lại phiên một lần.
- **Guard hook + red-team:** hook PreToolUse của Claude Code chặn ghi production
  khi không có phiếu duyệt, kiểm mức quyền theo App/Space, khớp PROJECT.md,
  giới hạn số lần ghi. Đã red-team trên tool MCP và trình duyệt; script REST
  của Kit tự kiểm phiếu duyệt.
- **Snapshot / diff / backup record / checkpoint tự động:** phiếu production tự
  chụp snapshot App; `app:diff` so snapshot với live/preview; sửa/xóa record cần
  backup record.
- **Revert bản preview:** hủy thay đổi đã stage nhưng chưa deploy.
- **Audit log nối hash:** `projects/<slug>/private/audit/`, kiểm tra bằng
  `node scripts/audit-verify.mjs`.
- **MCP 1.12.0 pin + fingerprint tool:** `@kintone/mcp-server` 1.12.0, readiness
  kiểm tra fingerprint `tools/list`.
- **Browser:** chỉ cho phép origin của profile (allowlist); chrome-devtools chạy `--isolated`.
- **REST:** giới hạn đồng thời (tối đa 4), retry GET khi 429/503, không retry ghi.

## Bằng chứng nghiệm thu

- Offline: `npm test`, `node scripts/validate-kit.mjs`,
  `node scripts/sync-claude-skills.mjs --check` pass.
- Drill live trên demo-vietnam (2026-12-05): 11/11 ca guard đúng; checkpoint,
  đổi preview, diff, revert chạy đúng; audit chain nguyên vẹn.
- Phiên Claude Code thật (2026-12-06): `get-app` được phép, `delete-records` bị
  guard KE từ chối, audit ghi nhận đủ.

## Nâng cấp

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.1.0-rc.1 upgrade --dry-run
npx github:jvmap1710/KintoneExpert-BSS#v1.1.0-rc.1 upgrade
```

- `.env` một môi trường kiểu cũ (`KINTONE_*`) vẫn chạy như trước (không có
  guard). Muốn dùng production: chuyển sang khối profile `KE_ENV_*` (mẫu:
  `platform/ke-kintone-mcp/.env.example`), chạy `node scripts/env-sync.mjs`,
  khởi động lại phiên một lần, rồi `node scripts/ke-readiness.mjs`.
- Chạy upgrade KHÔNG kèm `--skip-deps` để cài `@kintone/mcp-server` 1.12.0;
  nếu không, readiness báo BLOCKED.
- Shell không tương tác (CI, script) phải thêm `--yes`.

## Giới hạn đã biết

- Chưa có restore cài đặt live từ snapshot và migrate dev sang prod (dự kiến v1.1.0).
- Nội dung file JS/CSS customization chưa được snapshot.
- Đăng nhập bằng password không dùng được khi tài khoản bật 2FA (dùng tài khoản
  tích hợp không 2FA hoặc API token).
- Cắt bớt đuôi audit log chưa được phát hiện (chỉ phát hiện sửa/xóa giữa chuỗi).
- Hook chỉ chặn tool MCP và trình duyệt. Lệnh shell tự viết (ví dụ curl gọi thẳng
  REST) không đi qua hook: dùng tài khoản tích hợp có quyền tối thiểu trên production.
- Codex không hỗ trợ profile production (không có hook PreToolUse): chỉ dùng profile test.
