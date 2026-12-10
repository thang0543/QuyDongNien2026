# Quỹ ăn uống

Quỹ chung cho nhóm bạn đi ăn uống: ghi lại ai góp bao nhiêu, mỗi lần ăn chi bao nhiêu, kèm ảnh hóa đơn.
Cần Node.js 22.13 trở lên.

- **Góp tiền**: ghi tên người góp và số tiền.
- **Ghi khoản chi**: ghi ăn gì, ở đâu, bao nhiêu tiền; ai trả thì ghi tên (không bắt buộc); chụp ảnh hóa đơn.
- Bấm vào một khoản trong **Lịch sử** để sửa, thêm/bỏ ảnh hoặc xóa.
- Bấm tên một người trong **Ai góp bao nhiêu** để xem các khoản của người đó.

## Chạy trên Cloudflare Workers

Worker nằm trong `worker/`, cấu hình trong `wrangler.jsonc`. Dữ liệu lưu ở **D1** (`quy-an-uong`),
ảnh hóa đơn ở **R2** (`quy-an-uong-photos`). Cả hai được `wrangler deploy` tự tạo ở lần deploy đầu;
bảng dữ liệu do Worker tự tạo.

Trên trang Cloudflare (Workers & Pages → Import repository):

| Mục | Giá trị |
| --- | --- |
| Project name | `quydongniendtt2026` (phải trùng `name` trong `wrangler.jsonc`) |
| Build command | để trống |
| Deploy command | `npx wrangler deploy` |

### Bật đăng nhập (bắt buộc)

App không có tài khoản riêng. Đăng nhập dùng **Cloudflare Access**; khi chưa cấu hình, API trả 503 và không cho đọc dữ liệu.

1. Zero Trust → Access → Applications → **Add an application** → *Self-hosted*.
   Domain: `quydongniendtt2026.<tài-khoản>.workers.dev`. Policy: *Allow*, Include → *Emails* của nhóm bạn.
   (Hoặc: Worker → Settings → Domains & Routes → workers.dev → bật **Cloudflare Access**.)
2. Mở application vừa tạo, chép **Application Audience (AUD) Tag**.
3. Điền vào `wrangler.jsonc` rồi push:
   - `ACCESS_TEAM_DOMAIN`: `<ten-nhom>.cloudflareaccess.com` (Zero Trust → Settings → Custom Pages / Team domain)
   - `ACCESS_AUD`: tag ở bước 2

Worker kiểm tra chữ ký JWT của Access trên mọi yêu cầu `/api/*` và ghi email người dùng vào bảng `audit`.

### Chạy thử Worker trên máy

```bash
npm install
cp .dev.vars.example .dev.vars   # chỉ dùng trên máy: tắt đăng nhập
npm run dev                      # http://localhost:8787, D1/R2 giả lập trong .wrangler/
```

## Chạy bằng Node.js trên máy (bản cũ)

```bash
npm start      # mở http://localhost:3000
npm run seed   # (tùy chọn) tạo dữ liệu mẫu, chỉ chạy khi chưa có dữ liệu
```

Dữ liệu nằm trong thư mục `data/` (`quy.json` và ảnh trong `photos/`). Bản này chỉ mở được trên chính máy đang chạy.

## Kiểm thử

```bash
npm test       # server Node (test/api.test.js) và Worker trên SQLite thật (test/worker.test.js)
```
