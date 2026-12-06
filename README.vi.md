<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/logo-light.png">
    <img alt="WebbiOS Logo" src="./.github/assets/logo-light.png" height="80" style="margin-bottom: 20px;">
  </picture>
  <p><strong>WebbiOS | Next-Gen Business Growth Platform</strong></p>
  <p>Xây dựng website, ứng dụng và hệ thống vận hành doanh nghiệp trên nền tảng mô-đun Cloudflare-native. Lõi mã nguồn mở (Core), làm chủ toàn diện dữ liệu và thiết kế theo định hướng Free-first.</p>

  *Đọc tài liệu bằng ngôn ngữ khác: [English](README.md).*

  <p>
    <a href="https://webbios.dev">Website</a> •
    <a href="https://docs.webbios.dev/">Tài liệu (Docs)</a> •
    <a href="https://www.facebook.com/webbios.dev">Facebook Fanpage</a>
  </p>
</div>

---

## 🚀 Tổng quan

**WebbiOS** là **Next-Gen Business Growth Platform** do **CBC GROUP** khởi tạo — nền tảng phát triển mô-đun theo định hướng **Free-first** và **Cloudflare-native** phục vụ xây dựng website, ứng dụng, CRM, ERP và hệ thống vận hành nội bộ với quyền sở hữu toàn diện mã nguồn và dữ liệu.

Repository này lưu trữ **WebbiOS Core** (`cbcgroupteam/WebbiOS`) — phần lõi nền tảng mã nguồn mở (**AGPLv3**). Mã nguồn hiện tại (`As-Built`) đang được tiến hóa từng bước theo **Kiến trúc Mục tiêu** được đặc tả công khai tại thư mục [`architecture/`](architecture/CORE_ARCHITECTURE.md).

> **Ranh giới Mã nguồn mở:** **WebbiOS Core** được phát hành theo giấy phép mã nguồn mở **AGPLv3**. Các Apps, Themes độc lập hoặc mô-đun mở rộng ngoài Core có thể áp dụng giấy phép riêng.

## 🏗️ Kiến trúc (`As-Built` vs `Target`)

WebbiOS Core được tổ chức dưới dạng **Monorepo** (`pnpm` + `Turborepo`), tách biệt hạ tầng nền tảng lõi khỏi các Apps độc lập và các Theme frontend không phụ thuộc framework.

> **Bộ Đặc tả Kiến trúc Mục tiêu (Baseline `v1.1.0`):**
> Tài liệu kỹ thuật công khai nằm tại [`architecture/`](architecture/CORE_ARCHITECTURE.md) và [`AGENTS.md`](AGENTS.md). Mỗi tệp giữ phiên bản hiệu lực riêng:
> - **`v1.1.0`:** [`CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md), [`APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md), [`CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)
> - **`v1.0.0`:** [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md), [`AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md), [`AGENTS.md`](AGENTS.md)
>
> Các đặc tả trong `architecture/` là **Kiến trúc Mục tiêu**, **không** khẳng định mã nguồn hiện tại đã triển khai đầy đủ hay sẵn sàng production.

### Các Gói Hiện hữu (`As-Built`)
1. **Core Kernel**:
   - **`@webbios/api`** (`apps/api`): Cloudflare Worker dùng [Hono](https://hono.dev/) cho định tuyến lõi, xác thực, RBAC và API nền tảng.
   - **`@webbios/db`** (`packages/db`): Tầng schema và ORM dùng [Drizzle ORM](https://orm.drizzle.team/) cho Cloudflare D1.
2. **Dashboard, SDK & Công cụ Dùng chung**:
   - **`@webbios/dashboard`** (`apps/dashboard`): Vỏ quản trị (Micro-Frontend host) xây dựng bằng Vite, React và Tailwind CSS.
   - **`@webbios/ui`** (`packages/ui`): Thư viện component dùng chung cho Dashboard.
   - **`@webbios/sdk`** (`packages/sdk`): SDK TypeScript và middlewares tương tác với dịch vụ lõi WebbiOS.
   - **`@webbios/cli`** (`packages/cli`): Công cụ dòng lệnh và đóng gói hỗ trợ phát triển.
3. **Thành phần Storefront Legacy (Bảo toàn cho các trang đang hoạt động)**:
   - **`webbios-storefront-engine`** (`apps/storefront-engine`) & **`@webbios/storefront-ui`** (`packages/storefront-ui`): Các gói kết xuất storefront legacy được giữ lại trong quá trình chuyển đổi sang frontend độc lập không phụ thuộc framework.

### Công nghệ sử dụng
- **Tính toán (Compute)**: Cloudflare Workers (và Cloudflare Pages cho frontend độc lập)
- **Cơ sở dữ liệu**: Cloudflare D1 (SQLite)
- **Lưu trữ đối tượng (Object Storage)**: Cloudflare R2
- **Bộ nhớ đệm (Caching)**: Cloudflare KV & Worker Cache API
- **Framework**: React 19, Vite, Hono, Tailwind CSS
- **Công cụ**: TypeScript, pnpm, Turborepo

## 💎 Bốn Trụ cột Sản phẩm

WebbiOS được tổ chức quanh bốn trụ cột độc lập:

1. **The Kernel API** — *One API. Every capability.* Một điểm vào API thống nhất cho mỗi instance, cung cấp xác thực fail-closed, RBAC, local registry và định tuyến theo quyền hạn/năng lực đã cài đặt *(kiến trúc mục tiêu)*.
2. **Universal Dashboard** — *One dashboard. Complete control.* Giao diện quản trị tập trung cho Identity/RBAC, File Manager, App Manager, Theme Manager và Core Update *(phạm vi mục tiêu)*.
3. **Themes** — *Complete frontend freedom.* Xây dựng bằng framework tùy chọn, triển khai độc lập (như Cloudflare Pages) và kết nối WebbiOS qua một API thống nhất.
4. **Apps** — *Extend without limits to your imagination.* Các mô-đun nghiệp vụ độc lập gồm App Worker, Micro-Frontend và cơ sở dữ liệu D1 tách biệt khi có trạng thái *(đặc tả mục tiêu tại [`architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md))*.

## ✨ Nguyên tắc Kiến trúc & Năng lực

- **Open Source (Core)** — *Own your platform. Own your data.* WebbiOS Core là mã nguồn mở theo giấy phép AGPLv3.
- **Edge Native** — *Built for the Cloudflare Edge.* Thiết kế chuyên biệt cho Cloudflare Workers, D1, R2, KV và Pages.
- **Free-first** — *Start lean. Scale as you grow.* Tối ưu để khởi chạy tinh gọn trên Cloudflare Free và mở rộng có dự báo sang Workers Paid theo hạn mức và biểu phí công khai của Cloudflare.
- **Extend Everything** — *Build beyond the Core.* Tách nghiệp vụ chuyên ngành sang các Apps độc lập mà không cần sửa Core.
- **Bảo mật & Cô lập Dữ liệu (Target)** — Xác thực fail-closed, phân quyền deny-by-default và quyền sở hữu D1 tách biệt theo từng App ([`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md)).
- **Toàn vẹn Phiên bản (Target)** — Tuân thủ SemVer 2.0.0 với release descriptor bất biến và vòng đời cập nhật có kiểm soát ([`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)).

## 📦 Bắt đầu (Phát triển Cục bộ)

### Yêu cầu
- Node.js (`v20+`)
- pnpm (`v9+`)
- Tài khoản Cloudflare (cho phát triển Wrangler / Cloudflare cục bộ)

### Thiết lập Local

1. **Clone repository:**
   ```bash
   git clone https://github.com/cbcgroupteam/WebbiOS.git
   cd WebbiOS
   ```

2. **Cài đặt các gói phụ thuộc:**
   ```bash
   pnpm install
   ```

3. **Cấu hình môi trường:**
   Sao chép `.env.example` thành `.env.dev` và cấu hình các biến môi trường cục bộ cần thiết.

4. **Chạy môi trường phát triển cục bộ:**
   ```bash
   pnpm run dev
   ```

Xem thêm [Tài liệu (Documentation)](https://docs.webbios.dev/) và bộ đặc tả kiến trúc mục tiêu tại [`architecture/`](architecture/CORE_ARCHITECTURE.md) để biết chi tiết kỹ thuật.

## 🤝 Đóng góp

Chúng tôi hoan nghênh mọi đóng góp từ cộng đồng! Bạn có thể tạo issue tại [GitHub Issues](https://github.com/cbcgroupteam/WebbiOS/issues) hoặc mở Pull Request.

1. Fork dự án
2. Tạo nhánh mới (`git checkout -b feature/amazing-feature`)
3. Commit thay đổi (`git commit -m 'feat: add amazing feature'`)
4. Push nhánh của bạn (`git push origin feature/amazing-feature`)
5. Mở Pull Request

## 📄 Giấy phép

**WebbiOS Core** (`cbcgroupteam/WebbiOS`) là phần mềm mã nguồn mở theo giấy phép **AGPLv3**. Xem chi tiết tại tệp [`LICENSE`](LICENSE).
