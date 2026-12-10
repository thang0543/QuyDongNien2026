# Quỹ ăn uống

Quỹ chung cho nhóm bạn đi ăn uống: ghi lại ai góp bao nhiêu, mỗi lần ăn chi bao nhiêu, kèm ảnh hóa đơn.
Không cần cài thư viện, chỉ cần Node.js 20 trở lên.

```bash
npm start      # mở http://localhost:3000
npm test       # chạy kiểm thử
npm run seed   # (tùy chọn) tạo dữ liệu mẫu, chỉ chạy khi chưa có dữ liệu
```

- **Góp tiền**: ghi tên người góp và số tiền.
- **Ghi khoản chi**: ghi ăn gì, ở đâu, bao nhiêu tiền; ai trả thì ghi tên (không bắt buộc); chụp ảnh hóa đơn.
- Bấm vào một khoản trong **Lịch sử** để sửa, thêm/bỏ ảnh hoặc xóa.
- Bấm tên một người trong **Ai góp bao nhiêu** để xem các khoản của người đó.

Dữ liệu nằm trong thư mục `data/` (`quy.json` và ảnh trong `photos/`). Muốn sao lưu thì chép cả thư mục này.
Muốn bắt đầu sổ trống: dừng máy chủ rồi xóa thư mục `data/`.

**Lưu ý:** chưa có đăng nhập, và ứng dụng chỉ mở được trên chính máy đang chạy `npm start`.
