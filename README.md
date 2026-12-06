<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/logo-light.png">
    <img alt="WebbiOS Logo" src="./.github/assets/logo-light.png" height="80" style="margin-bottom: 20px;">
  </picture>
  <p><strong>WebbiOS | Next-Gen Business Growth Platform</strong></p>
  <p>Build websites, apps, and business systems with a modular, Cloudflare-native platform. Open-source Core, full ownership, and Free-first by design.</p>

  *Read this in other languages: [Tiếng Việt](README.vi.md).*

  <p>
    <a href="https://webbios.dev">Website</a> •
    <a href="https://docs.webbios.dev/">Documentation</a> •
    <a href="https://www.facebook.com/webbios.dev">Facebook Fanpage</a>
  </p>
</div>

---

## 🚀 Overview

**WebbiOS** is a **Next-Gen Business Growth Platform** created by **CBC GROUP** — a Free-first, Cloudflare-native, modular development platform for building websites, apps, CRM, ERP, and internal business systems with full ownership of your source code and data.

This repository hosts **WebbiOS Core** (`cbcgroupteam/WebbiOS`), the open-source (**AGPLv3**) kernel and shared platform foundation. WebbiOS Core is evolving incrementally from its current **As-Built** codebase toward the modular **Target Architecture** documented under [`architecture/`](architecture/CORE_ARCHITECTURE.md).

> **Open-Source Boundary:** **WebbiOS Core** is open source under **AGPLv3**. Independent Apps, Themes, and external ecosystem modules may use separate licenses.

## 🏗️ Architecture (`As-Built` vs `Target`)

WebbiOS Core is organized as a **Monorepo** (`pnpm` + `Turborepo`) separating Core platform primitives from independent Apps and framework-agnostic Themes.

> **Target Architecture Specifications (`v1.1.0` Baseline):**
> Public technical specifications live in [`architecture/`](architecture/CORE_ARCHITECTURE.md) and [`AGENTS.md`](AGENTS.md). Individual documents carry their own effective revisions:
> - **`v1.1.0`:** [`CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md), [`APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md), [`CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)
> - **`v1.0.0`:** [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md), [`AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md), [`AGENTS.md`](AGENTS.md)
>
> Specifications in `architecture/` define the **Target** modular architecture and do **not** claim current codebase compliance or production readiness.

### Core Packages (`As-Built`)
1. **Core Kernel**:
   - **`@webbios/api`** (`apps/api`): Cloudflare Worker built with [Hono](https://hono.dev/) for core routing, authentication, RBAC, and platform APIs.
   - **`@webbios/db`** (`packages/db`): Database schema and ORM layer powered by [Drizzle ORM](https://orm.drizzle.team/) for Cloudflare D1.
2. **Dashboard, SDK & Shared Tooling**:
   - **`@webbios/dashboard`** (`apps/dashboard`): Micro-Frontend host admin shell built with Vite, React, and Tailwind CSS.
   - **`@webbios/ui`** (`packages/ui`): Shared UI components for the Dashboard.
   - **`@webbios/sdk`** (`packages/sdk`): TypeScript SDK and middlewares for interacting with WebbiOS Core services.
   - **`@webbios/cli`** (`packages/cli`): Developer CLI and packaging utilities.
3. **Legacy Storefront Packages (Preserved for Active Site Continuity)**:
   - **`webbios-storefront-engine`** (`apps/storefront-engine`) & **`@webbios/storefront-ui`** (`packages/storefront-ui`): Legacy React Server Streaming storefront packages retained while dependent sites migrate to independent, framework-agnostic frontends.

### Technologies
- **Compute**: Cloudflare Workers (and Cloudflare Pages for independent frontends)
- **Database**: Cloudflare D1 (SQLite)
- **Object Storage**: Cloudflare R2
- **Caching**: Cloudflare KV & Worker Cache API
- **Frameworks**: React 19, Vite, Hono, Tailwind CSS
- **Tooling**: TypeScript, pnpm, Turborepo

## 💎 Four Product Pillars

WebbiOS is structured around four independent pillars:

1. **The Kernel API** — *One API. Every capability.* A single API entry point per instance providing fail-closed authentication, RBAC, local registry, and capability-scoped routing to installed and authorized Apps *(target architecture)*.
2. **Universal Dashboard** — *One dashboard. Complete control.* Centralized admin host shell for Identity/RBAC, File Manager, App Manager, Theme Manager, and Core Update *(target scope)*.
3. **Themes** — *Complete frontend freedom.* Build with your preferred framework, deploy independently (e.g., Cloudflare Pages), and connect to WebbiOS through a unified API.
4. **Apps** — *Extend without limits to your imagination.* Independent business modules pairing isolated App Workers, Micro-Frontends, and dedicated D1 databases when stateful *(target specification in [`architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md))*.

## ✨ Architectural Principles & Capabilities

- **Open Source (Core)** — *Own your platform. Own your data.* WebbiOS Core is open source under AGPLv3.
- **Edge Native** — *Built for the Cloudflare Edge.* Designed for Cloudflare Workers, D1, R2, KV, and Pages.
- **Free-first** — *Start lean. Scale as you grow.* Designed to run well on Cloudflare Free and scale predictably to Workers Paid according to Cloudflare's published limits and pricing.
- **Extend Everything** — *Build beyond the Core.* Keep domain business logic in independent Apps without modifying Core.
- **Security & Data Isolation (Target)** — Fail-closed authentication, deny-by-default RBAC, and strict per-App D1 data ownership ([`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md)).
- **Version Integrity (Target)** — SemVer 2.0.0 with immutable release descriptors and controlled update lifecycles ([`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)).

## 📦 Getting Started (Local Development)

### Prerequisites
- Node.js (`v20+`)
- pnpm (`v9+`)
- A Cloudflare account (for local Wrangler / Cloudflare development)

### Local Setup

1. **Clone the repository:**
   ```bash
   git clone https://github.com/cbcgroupteam/WebbiOS.git
   cd WebbiOS
   ```

2. **Install dependencies:**
   ```bash
   pnpm install
   ```

3. **Configure environment:**
   Copy `.env.example` to `.env.dev` and configure the required local variables.

4. **Start local development:**
   ```bash
   pnpm run dev
   ```

See the [Documentation](https://docs.webbios.dev/) and the public target architecture specifications under [`architecture/`](architecture/CORE_ARCHITECTURE.md) for technical details.

## 🤝 Contributing

We welcome contributions from the community! Feel free to open an issue on [GitHub Issues](https://github.com/cbcgroupteam/WebbiOS/issues) or submit a Pull Request.

1. Fork the repository
2. Create a new branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'feat: add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## 📄 License

**WebbiOS Core** (`cbcgroupteam/WebbiOS`) is open-source software licensed under the **AGPLv3**. See the [`LICENSE`](LICENSE) file for full details.
