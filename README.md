# KE — Kintone Expert Kit

> **`1.1.2`: production được hỗ trợ trên Claude Code với guard;
> Codex chưa hỗ trợ profile production (dùng cho test).**
> Các ví dụ cài đặt bên dưới pin đúng tag này. Production chỉ qua profile `.env`
> và guard (xem mục "Dùng cho production (Claude Code)").

KE là bộ Kit giúp Codex hoặc Claude Code làm việc như một nhóm chuyên gia triển khai Kintone:

- **Tí — PM:** phạm vi, kế hoạch và điều phối.
- **Tèo — BA:** khảo sát, quy trình và yêu cầu nghiệp vụ.
- **LauDe — SA:** kiến trúc giải pháp, dữ liệu và tích hợp.
- **LeBa — Engineer:** cấu hình, phát triển và triển khai Kintone.
- **Mít — Tester:** test case, UAT và kiểm tra phát hành.
- **Cò — Expert Panel:** thảo luận phương án và rủi ro đa chuyên gia.

KE hỗ trợ Demo/PoC, triển khai dự án khách hàng, kiểm tra app hiện có và tư
vấn giải pháp. Kit dùng Kintone MCP cho cấu hình/dữ liệu, Playwright MCP cho
trải nghiệm thật trên trình duyệt và Chrome DevTools MCP cho debug sâu.

## Cài đặt

Yêu cầu:

- Node.js 22 trở lên.
- Codex CLI/app **hoặc** Claude Code (CLI/desktop).
- Google Chrome bản stable hiện hành chỉ khi cần kiểm tra bằng browser.
- Tài khoản Kintone phù hợp chỉ khi task thực sự cần tenant access.

Mở terminal tại thư mục muốn cài KE và chạy:

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.1.2 install
```

`install --yes` bỏ qua câu hỏi và dùng ngôn ngữ mặc định (English). Muốn đổi, thêm `--chat-language <ngôn ngữ>` và `--document-languages <danh sách>`, sửa `.codex/ke-preferences.toml`, hoặc chạy không kèm `--yes` để được hỏi.

Nâng một Kit đã cài mà vẫn giữ cấu hình và project:

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.1.2 upgrade --dry-run
npx github:jvmap1710/KintoneExpert-BSS#v1.1.2 upgrade
```

Upgrade kiểm tra file KE đã bị sửa, backup dưới `.codex/ke-backups/`, migrate
workspace cũ và validate lại. Chỉ dùng `--force` sau khi đã review conflict.

Cấu hình cài mới chuẩn bị toàn bộ tool do các MCP server cung cấp, gồm build,
deploy/status, browser và thao tác record phục vụ test. Sau khi dependencies,
cấu hình và credentials cần thiết đã sẵn sàng, trust project và reload Codex
một lần để nạp chung; không bật/tắt tool theo từng giai đoạn. Đây là luồng dự
kiến, không bảo đảm host không cần reload thêm khi lỗi hoặc đổi cấu hình.
`--skip-deps` chưa tạo một môi trường tool-ready. Tool được nạp không cấp quyền
thao tác: mọi ghi, deploy, xóa và test data vẫn theo phạm vi được duyệt.

Nếu installer mới báo cấu hình KE cũ có `enabled_tools`/`disabled_tools`, nó
dừng trước khi thay file. Chỉ khi muốn đổi sang full-tool default, thêm
`--enable-all-tools --dry-run` vào lệnh upgrade để review, sau đó chạy upgrade
với `--enable-all-tools`. `--force` không thay thế opt-in này; hạn chế do host
hoặc quản trị viên áp dụng vẫn có hiệu lực.

### Nếu đã cài và cấu hình KE từ phiên bản cũ

Không chạy lại `install` để nâng phiên bản. Tại đúng thư mục project đã cài KE,
chạy dry-run trước:

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.1.2 upgrade --dry-run
```

Đọc các mục `conflicts`, `fromVersion`, `toVersion` và `backupRoot`. Nếu không
có conflict ngoài dự kiến, chạy:

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.1.2 upgrade
```

Upgrade xử lý cấu hình hiện có như sau:

- Giữ nguyên `platform/ke-kintone-mcp/.env`, Kintone domain và credentials đã
  cấu hình. Installer chỉ tạo `.env` từ mẫu nếu file này chưa tồn tại.
- Giữ nguyên `.codex/ke-preferences.toml`, gồm ngôn ngữ chat và ngôn ngữ tài
  liệu. Muốn đổi, truyền lại `--chat-language` hoặc `--document-languages`.
- Merge block do KE quản lý trong `AGENTS.md`, `.gitignore` và
  `.codex/config.toml`; nội dung riêng nằm ngoài block KE được giữ lại.
- Không xóa project, input, output, evidence hoặc custom file nằm ngoài danh
  sách file do KE quản lý.
- Backup file KE hiện tại và manifest trước khi thay đổi, sau đó tự migrate
  project cũ sang Project State Manager.
- Nếu một file KE-managed đã được sửa thủ công, upgrade dừng và liệt kê
  conflict. Review bản hiện tại với bản backup trước khi dùng `--force`;
  `--force` cho phép KE thay file đó bằng bản mới.

Nếu trước đây đã tùy biến trực tiếp một skill hoặc script mặc định của KE, nên
chuyển phần tùy biến cần giữ sang file riêng hoặc `AGENTS.md` ngoài managed
block rồi mới dùng `--force`.

Sau khi upgrade:

```powershell
npm --prefix platform/ke-kintone-mcp run check
node scripts/ke-project.mjs list
node scripts/ke-project.mjs validate --all
```

`check` chỉ kiểm tra cấu hình cục bộ. Nếu cần kiểm tra kết nối tenant, làm theo
mục “Kết nối Kintone” trong [docs/USER-GUIDE.md](https://github.com/jvmap1710/KintoneExpert-BSS/blob/main/docs/USER-GUIDE.md) với environment, test plan, App scope và chấp thuận riêng.

Sau đó đóng và mở lại project trong Codex, trust project và bắt đầu một chat
mới để Codex nạp lại skill và MCP. Nếu `check` vẫn đọc giá trị `.env` cũ, đóng
toàn bộ cửa sổ Codex/VS Code đang giữ environment rồi mở lại.

Installer sẽ:

1. Cài các skill và hướng dẫn vận hành của KE.
2. Cài Kintone MCP, browser MCP và OfficeCLI runtime.
3. Tạo file cấu hình `.env` mẫu nhưng không ghi sẵn credentials.
4. Giữ nguyên nội dung có sẵn trong `AGENTS.md`, `.gitignore` và
   `.codex/config.toml`.

Installer cũng hỏi ngôn ngữ chat và ngôn ngữ tài liệu output. Mặc định của cả
hai là English; user có thể nhập tên ngôn ngữ bất kỳ. Nếu cần hai bản tài liệu,
nhập các ngôn ngữ cách nhau bằng dấu phẩy, ví dụ `English, Vietnamese`. KE sẽ
tạo hai file riêng có cùng nội dung/version và suffix ngôn ngữ.

## Plug-in Kintone native

Knowledge base [Native Kintone plug-ins](skills/ke-sa-laude/references/native-plugin-catalog.md)
bao phủ 30 mục trong catalog SEA, đối chiếu ngày 2026-11-18; đây là bằng chứng
tài liệu, chưa phải kết quả test trên tenant. LauDe dùng để tư vấn;
[LeBa](skills/ke-engineer-leba/references/plugin-installation.md) cài và cấu
hình. Cài plug-in qua helper có kiểm soát
`npm --prefix platform/ke-kintone-mcp run plugins:install` (phạm vi tenant, cần
chấp thuận riêng cho đúng plug-in/App; xem `plugin-installation.md`). Không cài
tất cả plug-in khi cài Kit hay tạo Space.


## Dùng với Claude Code

Từ `1.0.24-beta.1`, một thư mục cài KE dùng được cho cả Codex và Claude Code;
hai bên dùng chung `skills/`, `projects/`, `.env` và trạng thái `.codex/ke-*`.
Installer ghi thêm `.mcp.json` (MCP server kintone hoặc `kintone-<tên>` theo profile, playwright,
chrome-devtools), `CLAUDE.md` (import `AGENTS.md`) và `.claude/skills/` (adapter
gọi đúng skill trong `skills/`). Nội dung riêng của bạn trong `.mcp.json` và
`CLAUDE.md` được giữ nguyên khi upgrade.

1. Mở thư mục đã cài trong Claude Code (CLI `claude` hoặc tab Code của app).
2. Duyệt các project MCP server khi được hỏi, rồi kiểm tra bằng `/mcp`.
3. Chào `hello` hoặc gọi thẳng skill, ví dụ `/ke-router`, `/ke-engineer-leba`.

Quyền tool của Claude Code chỉ là lớp bảo vệ của host; mọi ghi, deploy, xóa và
test data vẫn cần chấp thuận theo đúng phạm vi như khi dùng Codex. Bảng đối
chiếu chi tiết: `skills/ke-router/references/host-compatibility.md`.

## Dùng cho production (Claude Code)

Ít cấu hình: một file `.env`, một lệnh đồng bộ, khởi động lại một lần.

1. Điền `platform/ke-kintone-mcp/.env` theo khối profile (mẫu đầy đủ: [.env.example](platform/ke-kintone-mcp/.env.example)):

   ```text
   KE_ENV_TEST_BASE_URL=https://your-test-subdomain.cybozu.com
   KE_ENV_TEST_USERNAME=...
   KE_ENV_TEST_PASSWORD=...
   KE_ENV_TEST_ROLE=test

   KE_ENV_PROD_BASE_URL=https://your-prod-subdomain.cybozu.com
   KE_ENV_PROD_USERNAME=...
   KE_ENV_PROD_PASSWORD=...
   KE_ENV_PROD_ROLE=production
   KE_ENV_PROD_APPS=120:deploy
   ```

2. Chạy `node scripts/env-sync.mjs` (đăng ký mỗi profile một MCP server `kintone-<tên>`).
3. Khởi động lại phiên Claude Code một lần, duyệt các server `kintone-<tên>`.
4. Chạy `node scripts/ke-readiness.mjs`.

Guard (hook của Claude Code) làm gì:

- Chặn ghi production khi không có phiếu duyệt (một phiếu cho cả thay đổi, gắn App và tool).
- Phiếu tự chụp snapshot các App trước khi sửa.
- Sửa/xóa record cần backup record trước.
- Ghi audit log nối hash; kiểm tra bằng `node scripts/audit-verify.mjs`.
- Hủy được thay đổi preview chưa deploy (revert).

Khôi phục: `app:restore` đưa snapshot về preview (deploy là bước riêng, cần phiếu riêng); `app:migrate-plan` đổi App ID/user/nhóm
theo file mapping từ snapshot dev thành bản mong muốn cho prod (thiếu mapping thì chặn). Thứ tự các bước:
`skills/ke-engineer-leba/references/production-change-runbook.md`.

Giới hạn: plug-in và icon dạng file phải làm tay; đăng nhập bằng password không dùng được khi bật 2FA
(dùng tài khoản tích hợp không 2FA hoặc API token). Hook chỉ chặn tool MCP và trình duyệt,
không chặn lệnh shell tự viết: tài khoản production nên có quyền tối thiểu. Nâng cấp: chạy `upgrade` không kèm `--skip-deps`.
Chi tiết: [USER-GUIDE](docs/USER-GUIDE.md) và [release notes](docs/RELEASE-1.1.2.md).

## Dùng với Codex

1. Mở thư mục đã cài trong Codex app hoặc Codex CLI tương tác và **trust** project. Codex chỉ nạp `.codex/config.toml` của project khi đã trust; `codex exec` không có bước trust.
2. Kiểm tra MCP bằng `/mcp`, rồi chào `hello` hoặc nêu thẳng mục tiêu.
3. REST helper của Kit cần mạng, còn sandbox mặc định của Codex tắt mạng: Codex sẽ xin chạy lệnh ngoài sandbox, bạn duyệt theo luật approval của Kit. Không khuyến nghị bật mạng mặc định.

MCP trên Codex app chưa được xác minh live trong bản này. Bảng đối chiếu chi tiết: `skills/ke-router/references/host-compatibility.md`.


## Bắt đầu nhanh

Sau khi cài và mở project trong Codex hoặc Claude Code, có thể bắt đầu bằng `hello` hoặc mô tả
thẳng mục tiêu. Lời chào và tư vấn offline không cần credentials, đăng nhập
browser, tenant access hay workspace. Nếu user nêu yêu cầu rõ, KE xử lý trực
tiếp thay vì bắt chọn menu. Có thể gọi thẳng Tèo (BA), LauDe (SA), LeBa
(Engineer), Mít (Tester), Cò (Expert Panel) hoặc Tí (PM) khi phù hợp; không cần
chạy qua PM hay toàn bộ vai trò nếu task không cần.

Với phân tích/tư vấn ad-hoc, trao đổi ngay trong chat. Với công việc cần lưu
artefact hoặc theo dõi dự án, KE tóm tắt danh tính dự án và mục tiêu để user xác
nhận trước khi tạo workspace và các thư mục cần thiết. Xác nhận workspace chỉ
cho phép chuẩn bị không gian làm việc; không đồng nghĩa với quyền truy cập
tenant, đọc App/record hay ghi dữ liệu. Những thao tác đó cần phạm vi và chấp
thuận riêng.

## Hướng dẫn chi tiết

Các mục sau nằm trong [docs/USER-GUIDE.md](https://github.com/jvmap1710/KintoneExpert-BSS/blob/main/docs/USER-GUIDE.md): ba mẫu Excel chuẩn cho BA, kết nối Kintone, browser evidence, workspace dự án, chọn định dạng tài liệu (HTML/DOCX/XLSX/PPTX).


## Nguyên tắc an toàn

- Mặc định chỉ đọc Kintone khi khảo sát.
- Mọi thay đổi hoặc deploy đều cần xác nhận theo quy tắc trong `AGENTS.md`.
- Bộ tool được nạp không phải authorization theo App/account. Các hạn chế
  user/host đặt riêng không được lách qua REST, browser/UI hoặc shell.
- Không commit credentials, token, dữ liệu cá nhân hoặc tài liệu khách hàng.
- Không ghi đè output đã tồn tại nếu chưa được user xác nhận.

Mã nguồn và các bản phát hành:
[github.com/jvmap1710/KintoneExpert-BSS](https://github.com/jvmap1710/KintoneExpert-BSS).
