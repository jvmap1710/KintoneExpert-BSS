# KE Kit 1.1.2

Date: 2026-12-09

Bản sửa lỗi cho 1.1.1. Các lỗi này được tìm ra khi cài mới từ GitHub và dùng
thử như một người dùng mới trên tenant test: dựng 2 App có lookup và quy trình
duyệt, sửa production có ticket rồi rollback, chuyển cấu hình dev → prod.
Không đổi cách dùng.

## Sửa

- **Quyền theo Space (`KE_ENV_<TÊN>_SPACES`) giờ áp cho App trong Space đó.**
  Trước đây guard chỉ xét quyền theo App ID, nên tạo App xong trong Space được
  cấp quyền vẫn phải thêm App ID vào `.env` và khởi động lại phiên. Giờ Kit ghi
  nhớ App thuộc Space nào khi thấy App qua MCP (tạo hoặc đọc), áp cho cả tool
  MCP lẫn REST helper. Ghi production vẫn cần ticket như cũ. Cache nằm ở
  `.tmp/ke-app-spaces-<TÊN>.json`, cấm sửa tay; file hỏng thì không nâng quyền.
- **Hook đọc được kết quả MCP dạng chuỗi JSON.** Phiên Claude Code thật gửi kết
  quả tool cho hook dưới dạng chuỗi; bản sửa ở trên cần điều này để chạy.
- **Restore/migrate bật quản lý quy trình trước views/reports.** Kintone từ
  chối view lọc theo Status khi quy trình chưa bật, nên migrate App có quy trình
  sang App trống bị dừng giữa chừng. Nếu lỡ dừng, preview còn thay đổi dở: Kit
  chặn áp tiếp, huỷ bằng `app:deploy --revert` (có duyệt) rồi chạy lại.
- **`app:url`:** khi `.env` dùng profile, cần `--profile <TÊN>`; tài liệu đã ghi
  rõ và lệnh báo lỗi gọn thay vì stack trace.

## Tài liệu

- `install --yes` dùng ngôn ngữ mặc định English; đổi bằng `--chat-language`,
  `--document-languages`, hoặc chạy không `--yes`.
- Server trình duyệt của Kit là `playwright` trong `.mcp.json`; plugin
  Playwright khác của máy báo lỗi không phải lỗi Kit.
- Bộ lọc lookup (`filterCond`) chỉ lọc danh sách chọn trên giao diện, ghi qua
  API vẫn nhận.
- `--environment` phải khớp role profile, không thay cho việc phân loại App.

## Bằng chứng nghiệm thu

- Offline: `npm test`, `node scripts/validate-kit.mjs` pass. Test mới chạy trên
  code cũ thì fail, trên code đã sửa thì pass.
- Live, bản cài mới từ GitHub, tenant test:
  - Profile test chỉ có quyền Space: đổi tên view của App trong Space và deploy
    mà không sửa `.env`.
  - Profile production: đổi nhãn field có ticket, deploy, audit chain intact,
    restore về snapshot và deploy lại; diff so với snapshot gốc không khác.
  - Dev → prod: migrate-plan có file mapping, apply và deploy lên App đích với
    ticket production; diff live so với bản migrate không khác biệt.

## Nâng cấp

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.1.2 upgrade --dry-run
npx github:jvmap1710/KintoneExpert-BSS#v1.1.2 upgrade
```

## Giới hạn đã biết

Giống 1.1.1. Quyền theo Space chỉ áp khi Kit đã thấy App qua MCP; App chưa
từng đọc qua Kit thì liệt kê ở `KE_ENV_<TÊN>_APPS`.
