# Quỹ ăn uống

Quỹ chung cho nhóm bạn đi ăn uống: ghi lại ai góp bao nhiêu, mỗi lần ăn chi bao nhiêu, kèm ảnh hóa đơn.
Cần Node.js 22.13 trở lên.

- **Góp tiền**: ghi tên người góp và số tiền.
- **Ghi khoản chi**: ghi ăn gì, ở đâu, bao nhiêu tiền; ai trả thì ghi tên (không bắt buộc); chụp ảnh hóa đơn.
- Bấm vào một khoản trong **Lịch sử** để sửa, thêm/bỏ ảnh hoặc xóa.
- Bấm tên một người trong **Ai góp bao nhiêu** để xem các khoản của người đó.

## Chạy trên Cloudflare Workers

Worker nằm trong `worker/`, cấu hình trong `wrangler.jsonc`. Dữ liệu lưu ở **D1** (`quy-an-uong`),
ảnh hóa đơn ở **R2** (`quy-an-uong-photos`). Bảng dữ liệu do Worker tự tạo.

Trước lần deploy đầu, tạo bucket R2 bằng tay (token build của Cloudflare thường không có quyền tạo R2):
R2 Object Storage → bật R2 nếu chưa bật (gói miễn phí) → **Create bucket** → tên `quy-an-uong-photos`.
D1 được `wrangler deploy` tự tạo; nếu log báo không tạo được, vào Storage & Databases → D1 →
**Create** tên `quy-an-uong`, rồi thêm `"database_id": "<ID>"` vào `wrangler.jsonc`.

Trên trang Cloudflare (Workers & Pages → Import repository):

| Mục | Giá trị |
| --- | --- |
| Project name | `quydongniendtt2026` (phải trùng `name` trong `wrangler.jsonc`) |
| Build command | để trống |
| Deploy command | `npx wrangler deploy` |

### Tài khoản admin (bắt buộc để ghi)

Ai có link cũng **xem** được sổ quỹ. Chỉ tài khoản admin (`ADMIN_USERNAME`, mặc định `dtthang`)
được **thêm, sửa, xóa** khoản góp/chi và ảnh. Chưa cài mật khẩu thì không ai ghi được.

1. Trên máy, chạy `npm run hash-password`, gõ mật khẩu mới hai lần (ít nhất 8 ký tự, nên từ 15;
   mật khẩu phổ biến như `123456` bị từ chối). Lệnh in ra một dòng `pbkdf2-sha256.100000....`.
2. Cloudflare → Worker → **Settings → Variables and Secrets → Add** → Type **Secret**,
   Name `ADMIN_PASSWORD_HASH`, Value: dòng ở bước 1 → Deploy.
3. Mở trang, bấm **Admin đăng nhập**.

Muốn đổi mật khẩu: làm lại bước 1–2; mọi phiên đang đăng nhập sẽ bị đăng xuất.
Phiên đăng nhập kéo dài tối đa 12 giờ (tự đăng xuất sau 2 giờ không dùng). Sai 5 lần thì khóa 15 phút.

### Tùy chọn: chỉ cho nhóm xem (Cloudflare Access)

Nếu không muốn người ngoài xem, bật Cloudflare Access cho Worker (Settings → Domains & Routes →
workers.dev → Cloudflare Access) rồi điền `ACCESS_TEAM_DOMAIN` (`<ten-nhom>.cloudflareaccess.com`)
và `ACCESS_AUD` (Application Audience tag) trong `wrangler.jsonc`. Khi đó cả xem lẫn ghi đều cần
đăng nhập Access; ghi vẫn cần thêm tài khoản admin.

### Chạy thử Worker trên máy

```bash
npm install
cp .dev.vars.example .dev.vars   # rồi dán kết quả `npm run hash-password` vào ADMIN_PASSWORD_HASH
npm run dev                      # http://localhost:8787, D1/R2 giả lập trong .wrangler/
```

## Chạy bằng Node.js trên máy (bản cũ)

```bash
npm start      # mở http://localhost:3000
npm run seed   # (tùy chọn) tạo dữ liệu mẫu, chỉ chạy khi chưa có dữ liệu
```

Dữ liệu nằm trong thư mục `data/` (`quy.json` và ảnh trong `photos/`). Bản này chỉ mở được trên chính máy đang chạy, không có đăng nhập: ai dùng máy đó đều là admin.

## Kiểm thử

```bash
npm test       # server Node (test/api.test.js) và Worker trên SQLite thật (test/worker.test.js)
```
