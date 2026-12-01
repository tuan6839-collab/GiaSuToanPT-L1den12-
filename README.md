# Gia Sư AI Toán Phổ Thông (Lớp 1 – 12, Chương trình GDPT 2018)

**Tác giả:** Nguyễn Anh Tuấn – Trường THPT Trần Văn Dư

## Cấu trúc thư mục dự án

```text
├── index.html       # Giao diện chính của ứng dụng web (chạy trên GitHub Pages)
├── config.js        # Tệp cấu hình địa chỉ Cloudflare Worker & thông số mặc định
├── worker.js        # Mã nguồn Backend chạy trên Cloudflare Workers (Proxy Gemini API & Quản lý mã khóa)
├── wrangler.toml    # Tệp cấu hình triển khai Cloudflare Workers & KV Namespace
└── README.md        # Tài liệu hướng dẫn cài đặt và triển khai
```

## Bước 1: Triển khai Backend trên Cloudflare Workers

1. Đăng nhập [Cloudflare Workers](https://www.cloudflare.com/en-gb/developer-platform/products/workers/).
2. Tạo một Worker mới (ví dụ tên `quiet-glitter-7936`) và dán toàn bộ nội dung tệp **`worker.js`** vào trình soạn thảo, sau đó bấm **Deploy**.
3. Vào **Storage & Databases → KV** trên Cloudflare, tạo một Namespace mới tên `KEYS_KV`.
4. Quay lại Worker vừa tạo → **Settings → Bindings → Add → KV Namespace**:
   - **Variable name:** `KEYS_KV`
   - **KV namespace:** Chọn namespace vừa tạo.
5. Vào **Settings → Variables and Secrets → Add** để thêm 2 biến bí mật (chọn loại **Secret**):
   - `GEMINI_API_KEY`: API Key của Google Gemini.
   - `ADMIN_SECRET`: Mật khẩu quản trị dùng để cấp mã khóa học sinh ngay trên giao diện web.

## Bước 2: Đẩy mã nguồn lên GitHub & Bật GitHub Pages

1. Tạo Repository mới trên GitHub (ví dụ `gia-su-ai-toan-pt`).
2. Tải tất cả các tệp (`index.html`, `config.js`, `worker.js`, `wrangler.toml`, `README.md`) lên nhánh `main`.
3. Kiểm tra tệp **`config.js`**, đảm bảo `WORKER_URL` trùng khớp với đường dẫn `*.workers.dev` của thầy.
4. Vào **Settings → Pages** trên GitHub Repository:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main` / `/ (root)` → Bấm **Save**.
5. Mở đường dẫn GitHub Pages, bật mục **Ẩn/Hiện → Cài đặt & Cấp mã**, bấm **Kiểm tra kết nối Worker** để xác nhận hệ thống hoạt động.
