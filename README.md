# Quỹ ăn uống

Quỹ chung cho nhóm bạn đi ăn uống: ghi lại ai góp bao nhiêu, mỗi lần ăn chi bao nhiêu, kèm ảnh hóa đơn.
Cần Node.js 22.13 trở lên.

- **Góp tiền**: ghi tên người góp và số tiền.
- **Ghi khoản chi**: ghi ăn gì, ở đâu, bao nhiêu tiền; ai trả thì ghi tên (không bắt buộc); chụp ảnh hóa đơn.
- Bấm vào một khoản trong **Lịch sử** để sửa, thêm/bỏ ảnh hoặc xóa.
- Bấm tên một người trong **Ai góp bao nhiêu** để xem các khoản của người đó.

## Chạy trên Cloudflare Workers

Worker nằm trong `worker/`, cấu hình trong `wrangler.jsonc`. Dữ liệu và ảnh hóa đơn đều lưu ở **D1**
(`quy-an-uong`), không cần R2. Database được `wrangler deploy` tự tạo ở lần deploy đầu; bảng do Worker
tự tạo. Mỗi ảnh tối đa 1,8 MB (trang web tự nén ảnh trước khi gửi).

Trên trang Cloudflare (Workers & Pages → Import repository):

| Mục | Giá trị |
| --- | --- |
| Project name | `quydongniendtt2026` (phải trùng `name` trong `wrangler.jsonc`) |
| Build command | để trống |
| Deploy command | `npx wrangler deploy` |

### Tài khoản admin

Ai có link cũng **xem** được sổ quỹ. Chỉ tài khoản admin được **thêm, sửa, xóa** khoản góp/chi và ảnh:
bấm **Admin đăng nhập** ở góc trên.

Tài khoản admin được dựng sẵn trong `worker/admin-credential.js`, chỉ dưới dạng hash PBKDF2 của
tên đăng nhập và mật khẩu gộp lại; repo không chứa tên đăng nhập hay mật khẩu dạng chữ.

Đổi tài khoản: chạy `npm run hash-password`, rồi **hoặc** thay giá trị trong `worker/admin-credential.js`,
**hoặc** (an toàn hơn khi repo public) thêm Secret `ADMIN_CREDENTIAL_HASH` ở Cloudflare → Worker →
Settings → Variables and Secrets. Secret được ưu tiên; đổi tài khoản sẽ đăng xuất mọi phiên cũ.
Phiên đăng nhập tối đa 12 giờ (tự đăng xuất sau 2 giờ không dùng). Sai 5 lần thì khóa 15 phút.

### Tùy chọn: chỉ cho nhóm xem (Cloudflare Access)

Nếu không muốn người ngoài xem, bật Cloudflare Access cho Worker (Settings → Domains & Routes →
workers.dev → Cloudflare Access) rồi điền `ACCESS_TEAM_DOMAIN` (`<ten-nhom>.cloudflareaccess.com`)
và `ACCESS_AUD` (Application Audience tag) trong `wrangler.jsonc`. Khi đó cả xem lẫn ghi đều cần
đăng nhập Access; ghi vẫn cần thêm tài khoản admin.

### Chạy thử Worker trên máy

```bash
npm install
cp .dev.vars.example .dev.vars   # tùy chọn: để trống thì dùng tài khoản dựng sẵn
npm run dev                      # http://localhost:8787, D1 giả lập trong .wrangler/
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
