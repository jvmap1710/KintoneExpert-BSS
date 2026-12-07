# KE Kit 1.1.1

Date: 2026-12-07

Bản sửa lỗi cho 1.1.0. Các lỗi này được tìm ra khi khảo sát chỉ đọc 7 App thật,
liên kết chéo nhau (mua hàng: lookup, quy trình duyệt, JS customize, rev tới 341).
Không đổi cách dùng.

## Sửa

- **Icon dạng file:** Kintone cấp `fileKey` khác nhau cho live và preview, dù là
  cùng một ảnh. Trước đây `app:diff --to preview` báo nhầm "icon changed", và
  kế hoạch restore đòi "set the icon manually". Giờ hai bước này bỏ qua `fileKey`,
  chỉ so tên, kiểu và dung lượng ảnh. Đổi icon thật vẫn được báo.
- **`--config`:** nhận cả đường dẫn tính từ project (`private/x.json`) lẫn từ
  gốc Kit (`projects/S/private/x.json`), nhưng không nhận đường dẫn ra ngoài
  project. Khi không thấy file, Kit in rõ đã tìm ở đâu.
- **Restore `--dry-run`:** nêu tên các view và report sẽ bị bỏ vì không có trong
  snapshot.

## Bằng chứng nghiệm thu

- Offline: `npm test`, `node scripts/validate-kit.mjs` pass. Test mới chạy thử
  trên code cũ thì fail, trên code đã sửa thì pass.
- Khảo sát chỉ đọc (profile `role=production`, quyền `:read`): snapshot 7 App
  đọc đủ 16/16 vùng; so với live: không khác biệt ở cả 7 App. Các lỗi đã sửa ở
  1.1.0 (thứ tự mapping lookup, ID view/report, timestamp `app.json`) không tái
  diễn trên App thật. Không có thao tác ghi nào.

## Nâng cấp

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.1.1 upgrade --dry-run
npx github:jvmap1710/KintoneExpert-BSS#v1.1.1 upgrade
```

Từ bản cũ hơn 1.1.0: xem phần nâng cấp trong [release notes 1.1.0](RELEASE-1.1.0.md).

## Giới hạn đã biết

Giống 1.1.0. Mục "Restore không cảnh báo riêng từng view/report sẽ bị bỏ" đã
được sửa ở bản này.
