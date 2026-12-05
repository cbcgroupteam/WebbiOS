<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/logo-light.png">
    <img alt="WebbiOS Logo" src="./.github/assets/logo-light.png" height="80" style="margin-bottom: 20px;">
  </picture>
  <p><strong>WebbiOS | Nền tảng Lập trình Mã nguồn mở trên Cloudflare</strong></p>
  <p>Bộ mã nguồn hoàn chỉnh, sẵn sàng sử dụng ngay để xây dựng website, ứng dụng và hệ thống quản trị nội bộ tối ưu trên hạ tầng Cloudflare. Phát triển bởi CBC GROUP và chia sẻ vì cộng đồng.</p>

  *Đọc tài liệu bằng ngôn ngữ khác: [English](README.md).*

  <p>
    <a href="https://webbios.dev">Website</a> •
    <a href="https://docs.webbios.dev/">Tài liệu (Docs)</a> •
    <a href="https://www.facebook.com/webbios.dev">Facebook Fanpage</a>
  </p>
</div>

---

## 🚀 Tổng quan

**WebbiOS là nền tảng lập trình hoàn chỉnh được phát triển và vận hành để phục vụ nội bộ công ty CBC GROUP.**

Xuất phát từ chính nhu cầu kỹ thuật và hạ tầng thực tế tại CBC GROUP, WebbiOS ra đời nhằm thống nhất và vận hành toàn bộ hệ sinh thái sản phẩm của chúng tôi — từ trang chủ công ty (`cbcgroup.vn`), nền tảng thương mại điện tử (`coolmom.vn`), backend cho ứng dụng di động, cho đến hệ thống CRM nội bộ, tự động hóa tiếp thị (Marketing Automation) và các nghiệp vụ ERP phức tạp. Ngay từ đầu, các tiêu chí đặt ra rất khắt khe: hiệu năng cao, mở rộng linh hoạt, bảo mật tối đa, làm chủ hoàn toàn mã nguồn và dữ liệu, đồng thời tối ưu chi phí hạ tầng xuống mức thấp nhất có thể.

Sau khi đánh giá nhiều giải pháp SaaS thương mại cũng như mã nguồn mở trên thị trường, chúng tôi nhận thấy khoảng trống lớn giữa chi phí, hiệu năng và khả năng tùy biến. Khi tiếp cận hệ sinh thái serverless trên nền tảng Cloudflare (Workers, D1, R2, KV, Queues, AI và Cache API), chúng tôi đã tìm thấy lời giải trọn vẹn và bền vững cho bài toán đó.

Được xây dựng 100% trên hạ tầng Cloudflare, WebbiOS đã và đang vận hành ổn định trong thực tế tại CBC GROUP — giúp loại bỏ gánh nặng quản trị máy chủ, tối ưu ngân sách và để đội ngũ kỹ sư tập trung hoàn toàn vào việc phát triển sản phẩm và phục vụ khách hàng.

**Đây là bộ mã nguồn đã hoàn chỉnh — bất kỳ cá nhân hay doanh nghiệp nào cũng có thể tải về, triển khai và sử dụng ngay.** CBC GROUP quyết định chia sẻ mã nguồn WebbiOS với cộng đồng nhằm lan tỏa những giá trị tích cực, đồng thời mong muốn đồng hành cùng các lập trình viên để cùng nhau xây dựng và hoàn thiện một bộ mã nguồn ngày càng tối ưu hơn trên nền tảng Cloudflare.

## 🏗️ Kiến trúc

WebbiOS được cấu trúc dưới dạng **Monorepo** (sử dụng `pnpm` và `Turborepo`), tách biệt Core Kernel khỏi các Apps độc lập và các Theme frontend không phụ thuộc framework.

> **Hiện trạng Mã nguồn (`As-Built`) và Kiến trúc Mục tiêu (`v1.0.0 — OFFICIAL — EFFECTIVE`):**
> Bộ đặc tả kỹ thuật chi tiết được lưu tại [`architecture/CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md) (cùng [`AGENTS.md`](AGENTS.md)). Các tài liệu trong `architecture/` mô tả **Kiến trúc Mục tiêu** (`v1.0.0`, hiệu lực từ `05/12/2026`) và **không** khẳng định toàn bộ năng lực mục tiêu đã triển khai xong trong mã nguồn hiện tại.

### Các tầng cốt lõi (`As-Built`)
1. **Core Kernel (Tầng 1)**: Hệ thần kinh trung ương của WebbiOS.
   - **`@webbios/api`**: Cloudflare Worker xây dựng bằng [Hono](https://hono.dev/), xử lý định tuyến, xác thực, phân quyền (RBAC) và các API lõi.
   - **`@webbios/db`**: Tầng ORM sử dụng [Drizzle ORM](https://orm.drizzle.team/), tương tác với Cloudflare D1.
2. **Dashboard, SDK & UI Dùng chung**:
   - **`@webbios/dashboard`**: Bảng điều khiển quản trị (Dashboard Host) sử dụng kiến trúc Micro-Frontend (Vite, React, Tailwind CSS).
   - **`@webbios/ui`**: Thư viện component dùng chung cho Dashboard.
   - **`@webbios/sdk`**: SDK TypeScript và middlewares để tương tác với dịch vụ lõi WebbiOS.
   - **`@webbios/cli`**: Công cụ đóng gói và dòng lệnh hỗ trợ phát triển.
3. **Thành phần Storefront Legacy (Giữ nguyên cho các website đang hoạt động)**:
   - **`@webbios/storefront-engine`**: Worker kết xuất storefront legacy sử dụng React 19 Server Streaming (`renderToReadableStream`) từ cấu hình JSON.
   - **`@webbios/storefront-ui`**: Thư viện component storefront legacy *(các website công khai mới hướng tới frontend độc lập chỉ gọi API như Astro trên Cloudflare Pages; thành phần legacy được bảo toàn khi còn trang phụ thuộc)*.

### Công nghệ sử dụng
- **Tính toán (Compute)**: Cloudflare Workers (và Cloudflare Pages cho frontend độc lập)
- **Cơ sở dữ liệu**: Cloudflare D1 (SQLite)
- **Lưu trữ đối tượng (Object Storage)**: Cloudflare R2
- **Bộ nhớ đệm (Caching)**: Cloudflare KV & Worker Cache API
- **Framework**: React 19, Vite, Hono, Tailwind CSS
- **Công cụ**: TypeScript, pnpm, Turborepo

## 💎 Nền tảng (The Platform)

Được thiết kế cho Cloudflare Edge với bốn trụ cột mô-đun:

1. **The Kernel API**: API gateway và Local Registry chạy trên Cloudflare Edge cùng D1 và KV Cache.
2. **Universal Dashboard**: Bảng điều khiển quản trị với RBAC, Custom Domains, quản lý App/Theme và luồng cập nhật.
3. **Themes (Độc lập & API-Only)**: Tầng trình diễn độc lập (như Astro trên Cloudflare Pages) giao tiếp hoàn toàn qua API, quản lý bằng Theme Manager tối giản *(thay định hướng visual Theme Builder đơn khối; storefront engine legacy chỉ giữ cho tính liên tục của trang đang chạy)*.
4. **Apps (Mô-đun Độc lập)**: Kết hợp Micro-Frontend UI với App Worker và D1 tách biệt theo từng App (đặc tả mục tiêu tại [`architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md)).

## ✨ Tính năng nổi bật

### Nền tảng Lõi & Bảo mật (Core Platform & Security)
- **Phân quyền dựa trên vai trò (RBAC)**: Quản lý vai trò và quyền hạn chi tiết.
- **Tên miền tùy chỉnh & SSL (Custom Domains & SSL)**: Ánh xạ tên miền tại edge với cấp phát TLS.
- **Quản lý API Keys**: Tạo và quản lý mã khóa API đã băm cho các tích hợp hệ thống.
- **Luồng Cập nhật Core & App**: Giao diện quản lý cập nhật theo phiên bản *(vòng đời release bất biến có chữ ký được đặc tả mục tiêu tại [`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md))*.
- **Mạng lưới Biên Toàn cầu (Global Edge Network)**: Triển khai trên hạ tầng edge toàn cầu của Cloudflare.
- **Tự động mở rộng (Auto-Scaling)**: Thực thi Serverless Worker linh hoạt theo tải thực tế.

### Trải nghiệm Lập trình viên (Developer Experience)
- **Cơ sở dữ liệu Serverless**: Sức mạnh từ Cloudflare D1 (SQLite).
- **Edge Native Logic**: Chạy logic TypeScript trực tiếp trên Cloudflare Workers.
- **Real-time Webhooks**: Đăng ký các sự kiện hệ thống cho tích hợp ngoài.
- **Micro-Frontends**: Nạp mô-đun ứng dụng độc lập vào Dashboard Host.
- **Bộ nhớ đệm Đa tầng**: Hỗ trợ cache qua KV, Memory và Edge Cache API.
- **Cloudflare Bindings**: Tích hợp R2, Queues, Workers AI và Vectorize.

### Nội dung & Quản trị (Content & Management)
- **Phân phối Headless API-First**: Tách biệt API cho website độc lập, ứng dụng và client bên ngoài.
- **Quản lý Nội dung & Media Tích hợp**: Quản lý trang, tệp media và cấu hình hệ thống từ Dashboard.
- **Quản lý Ứng dụng/Giao diện (App/Theme Manager)**: Quản lý danh mục ứng dụng và theme từ bảng điều khiển.
- **Hỗ trợ đa ngôn ngữ (Global Multi-Language)**: Quốc tế hóa (i18n) hỗ trợ Dashboard, Apps và Settings trên hơn 11 ngôn ngữ.

## 📦 Bắt đầu

### Yêu cầu
- Node.js (v20+)
- pnpm (v9+)
- Tài khoản Cloudflare

### Cài đặt

1. **Clone repository:**
   ```bash
   git clone https://github.com/cbcgroupteam/webbios.git
   cd webbios
   ```

2. **Cài đặt các gói phụ thuộc (dependencies):**
   ```bash
   pnpm install
   ```

3. **Cấu hình môi trường:**
   Sao chép `.env.example` thành `.env.dev` và điền thông tin đăng nhập Cloudflare của bạn.

4. **Chạy ở môi trường local:**
   ```bash
   pnpm run dev
   ```

Vui lòng xem [Tài liệu (Documentation)](https://docs.webbios.dev/docs) và bộ đặc tả kiến trúc mục tiêu tại [`architecture/`](architecture/CORE_ARCHITECTURE.md) (`v1.0.0 — OFFICIAL — EFFECTIVE`) để biết thêm chi tiết kỹ thuật.

## 🤝 Đóng góp

Chúng tôi hoan nghênh mọi đóng góp từ cộng đồng! Cho dù bạn muốn sửa lỗi, cải thiện tài liệu, hay xây dựng tính năng mới, hãy kiểm tra [GitHub Issues](https://github.com/cbcgroupteam/webbios/issues) hoặc tạo một Pull Request.

1. Fork dự án
2. Tạo một nhánh mới (`git checkout -b feature/amazing-feature`)
3. Commit thay đổi (`git commit -m 'feat: add amazing feature'`)
4. Push nhánh của bạn (`git push origin feature/amazing-feature`)
5. Mở Pull Request

## 📄 Giấy phép

WebbiOS là phần mềm mã nguồn mở được cấp phép theo **AGPLv3**. Vui lòng xem file `LICENSE` để biết thêm chi tiết.
