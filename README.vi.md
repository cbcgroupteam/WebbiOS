<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/logo-light.png">
    <img alt="WebbiOS Logo" src="./.github/assets/logo-light.png" height="80" style="margin-bottom: 20px;">
  </picture>
  <p><strong>WebbiOS | AI-Native Business Growth Platform</strong></p>
  <p>An open-core platform designed to help businesses build, operate, automate, and grow with AI while retaining control of their data, infrastructure, and digital ecosystem.</p>

  *Đọc tài liệu bằng ngôn ngữ khác: [English](README.md).*

  <p>
    <a href="https://webbios.dev">Website</a> •
    <a href="https://docs.webbios.dev/">Tài liệu (Docs)</a> •
    <a href="https://www.facebook.com/webbios.dev">Facebook Fanpage</a>
  </p>
</div>

---

## 🚀 Tổng quan

**WebbiOS** là **AI-Native Business Growth Platform** do **CBC GROUP** khởi tạo — *An open-core platform designed to help businesses build, operate, automate, and grow with AI while retaining control of their data, infrastructure, and digital ecosystem.*

Repository này lưu trữ **WebbiOS Core** (`cbcgroupteam/WebbiOS`) — phần lõi nền tảng mã nguồn mở (**AGPLv3**) hoạt động độc lập. WebbiOS áp dụng nguyên tắc **Cloudflare First, Not Cloudflare Only**: Cloudflare Edge là môi trường triển khai tham chiếu ưu tiên theo định hướng Free-first hiện tại, trong khi kiến trúc mục tiêu dài hạn hỗ trợ triển khai linh hoạt trên hạ tầng Node.js tương thích qua các adapter năng lực *(Target / Planned — chưa hỗ trợ hay kiểm chứng hiện tại)*.

> **Ranh giới Mã nguồn mở & Hệ sinh thái:** **WebbiOS Core** được phát hành theo giấy phép mã nguồn mở **AGPLv3**. Các Apps và Themes độc lập (bao gồm cả danh mục thương mại của nhà phát triển thứ nhất và bên thứ ba) có thể phát triển ở repository độc lập và áp dụng giấy phép riêng theo quy định pháp lý hiện hành.

## 🏗️ Kiến trúc (`As-Built` vs `Target`)

WebbiOS Core được tổ chức dưới dạng **Monorepo** (`pnpm` + `Turborepo`), tách biệt hạ tầng nền tảng lõi khỏi các Apps độc lập (bao gồm **AI Services** phục vụ **AI Workspace** và Timeline trong Dashboard) và các Theme frontend không phụ thuộc framework. Xem tổng quan kiến trúc chi tiết, sơ đồ luồng xử lý và các hợp đồng mở rộng mục tiêu tại **[`ARCHITECTURE.md`](ARCHITECTURE.md)**.

```mermaid
flowchart TB
    classDef asbuilt fill:#e8f5e9,stroke:#2e7d32,stroke-width:1.5px,color:#1b5e20
    classDef foundation fill:#e3f2fd,stroke:#1565c0,stroke-width:1.5px,color:#0d47a1
    classDef planned fill:#fff8e1,stroke:#ef6c00,stroke-width:1.5px,stroke-dasharray:5 5,color:#e65100

    subgraph Clients["Clients & Frontend Độc lập (API-Only)"]
        direction LR
        Themes["Independent Themes<br/>(Astro / React / Pages)<br/>[As-Built]"]:::asbuilt
        AdminUI["Universal Dashboard<br/>(@webbios/dashboard + MFE Host)<br/>[As-Built Foundation]"]:::foundation
        ExtClients["Mobile / External Clients<br/>[As-Built]"]:::asbuilt
        AIClients["External AI / MCP Clients<br/>[Target / Planned]"]:::planned
    end

    subgraph Core["WebbiOS Core — Runtime Độc lập (AGPLv3 · Cloudflare Edge)"]
        direction TB
        Gateway["Core API Kernel (@webbios/api)<br/>Fail-Closed Auth · RBAC · Local Registry<br/>Single API Entry Point (/v1/apps/:slug/*)<br/>Inter-App Broker (/v1/broker/*)<br/>[As-Built Foundation]"]:::foundation
        CoreD1[("Core D1<br/>(wb_* & Local Registry)<br/>[As-Built]")]:::asbuilt
        CoreR2[("Core R2<br/>(Media Storage)<br/>[As-Built]")]:::asbuilt
        Gateway --- CoreD1
        Gateway --- CoreR2
    end

    subgraph Apps["Independent Business Apps (Mục tiêu Zero Core Redeploy)"]
        direction LR
        AppA["Stateful App Worker + MFE<br/>(ví dụ: CRM)<br/>[As-Built Foundation]"]:::foundation
        AppAD1[("App A D1 (Cô lập)<br/>[As-Built Foundation]")]:::foundation
        AppB["Stateful App Worker + MFE<br/>(ví dụ: Service Ops)<br/>[As-Built Foundation]"]:::foundation
        AppBD1[("App B D1 (Cô lập)<br/>[As-Built Foundation]")]:::foundation
        AISvc["AI Services Độc lập<br/>5 nhà cung cấp · Chat · Ảnh · Giới hạn chi tiêu<br/>[As-Built Foundation]"]:::foundation
        AppExt["Tiện ích Mở rộng Dự kiến<br/>AI hành động trong App · Workflows ·<br/>Event Delivery · MCP<br/>[Target / Planned]"]:::planned
        AppA --- AppAD1
        AppB --- AppBD1
    end

    subgraph ControlPlane["Control Plane Tùy chọn (Ngoài luồng Runtime)"]
        CP["Release Registry & Signed Distribution<br/>(Không nằm trên đường request nghiệp vụ)<br/>[As-Built Foundation]"]:::foundation
    end

    Themes -->|"Runtime HTTPS (Single API)"| Gateway
    AdminUI -->|"Runtime HTTPS + MFE"| Gateway
    ExtClients -->|"Runtime HTTPS / Scoped Tokens"| Gateway
    AIClients -.->|"Planned: MCP / Scoped API"| Gateway

    Gateway -->|"Runtime: Authenticated HTTPS +<br/>ES256 JWT ngắn hạn"| AppA
    Gateway -->|"Runtime: Authenticated HTTPS +<br/>ES256 JWT ngắn hạn"| AppB
    Gateway -->|"Runtime: Chat & Tạo ảnh (ES256)"| AISvc
    Gateway -.->|"Planned: AI App Actions ·<br/>Capability Contracts & CloudEvents"| AppExt
    AppA <-->|"Runtime: Brokered Contracts"| Gateway
    AppB <-->|"Runtime: Brokered Contracts"| Gateway

    CP -.->|"Phân phối Bản phát hành (Out-of-Band)<br/>Vận hành 100% độc lập khi Offline"| Core
```

> **Chú giải sơ đồ:** Xanh lá `[As-Built]` = đã triển khai; Xanh dương `[As-Built Foundation]` = nền tảng đã xây dựng trong mã nguồn (chờ kiểm chứng thực tế đa-App/MFE); Vàng nét đứt `[Target / Planned]` = kiến trúc mục tiêu, chưa triển khai. Mũi tên nét liền (`-->`) = luồng request runtime; mũi tên nét đứt (`-.->`) = phân phối ngoài luồng (`Out-of-Band`) hoặc luồng dự kiến có gắn nhãn `Planned:`.

> **Kiến trúc Công khai & Bộ Đặc tả Kỹ thuật:**
> Bắt đầu từ **[`ARCHITECTURE.md`](ARCHITECTURE.md)** để xem tổng quan (`As-Built` vs `Target / Planned`). Các đặc tả kỹ thuật chuẩn nằm tại [`architecture/`](architecture/CORE_ARCHITECTURE.md) và [`AGENTS.md`](AGENTS.md):
> - **`v2.0.0`:** [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md)
> - **`v1.2.0`:** [`CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)
> - **`v1.1.1`:** [`CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md) *(có hiệu lực sau khi hoàn tất hợp nhất)*
> - **`v1.1.0`:** [`APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md), [`AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md), [`AGENTS.md`](AGENTS.md)
>
> Các đặc tả trong `architecture/` là **Kiến trúc Mục tiêu**, **không** khẳng định mã nguồn hiện tại đã triển khai đầy đủ hay sẵn sàng production cho các năng lực dự kiến.

### Các Gói Hiện hữu (`As-Built`)
1. **Core Kernel**:
   - **`@webbios/api`** (`apps/api`): Cloudflare Worker dùng [Hono](https://hono.dev/) cho định tuyến lõi, xác thực, RBAC và API nền tảng.
   - **`@webbios/db`** (`packages/db`): Tầng schema và ORM dùng [Drizzle ORM](https://orm.drizzle.team/) cho Cloudflare D1.
2. **Dashboard, SDK & Công cụ Dùng chung**:
   - **`@webbios/dashboard`** (`apps/dashboard`): Vỏ quản trị (Micro-Frontend host) xây dựng bằng Vite, React và Tailwind CSS.
   - **`@webbios/ui`** (`packages/ui`): Thư viện component dùng chung cho Dashboard.
   - **`@webbios/sdk`** (`packages/sdk`): SDK TypeScript và middlewares tương tác với dịch vụ lõi WebbiOS.
   - **`@webbios/cli`** (`packages/cli`): Công cụ dòng lệnh và đóng gói hỗ trợ phát triển.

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

- **Open Source (Core)** — *Làm chủ dữ liệu. Tự do tự lưu trữ Core.* WebbiOS Core là mã nguồn mở theo giấy phép AGPLv3 và vận hành độc lập 100%; các Apps và Themes độc lập tuân theo giấy phép riêng tương ứng.
- **Edge Native & Cost-Aware** — *Thiết kế cho Cloudflare Edge.* Tối ưu để khởi chạy tinh gọn trên Cloudflare Free, mở rộng có dự báo sang Workers Paid và minh bạch yêu cầu tài nguyên mà không gây sốc chi phí *(công bố tài nguyên & giám sát chi phí: Target)*.
- **Extend Everything** — *Mở rộng vượt ra ngoài Core.* Tách nghiệp vụ chuyên ngành, trường tùy chỉnh (`Custom Fields`), quy trình tự động hóa và dịch vụ AI độc lập sang các Apps tách biệt qua hợp đồng năng lực và sự kiện mở có phiên bản *(Target)*.
- **Global-Ready by Design (Target)** — Chuẩn quốc tế (`BCP 47`, `ISO 3166`, `ISO 4217`, `ISO 8601`, `IANA TZ`) với thứ tự ưu tiên ngôn ngữ `User > Instance > en` và tách quy tắc thuế/kế toán địa phương sang Apps thay vì tách nhánh Core theo quốc gia.
- **Bảo mật & Cô lập Dữ liệu (As-Built Foundation / Target)** — Xác thực fail-closed, phân quyền deny-by-default, token ủy quyền ES256 ngắn hạn và quyền sở hữu D1 tách biệt theo từng App ([`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md)).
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
