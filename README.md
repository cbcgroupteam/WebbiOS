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

WebbiOS Core is organized as a **Monorepo** (`pnpm` + `Turborepo`) separating Core platform primitives from independent Apps and framework-agnostic Themes. For a full architectural walkthrough, sequence diagrams, and planned extensibility contracts, see **[`ARCHITECTURE.md`](ARCHITECTURE.md)**.

```mermaid
flowchart TB
    subgraph Clients["Clients & Independent Frontends (API-Only)"]
        direction LR
        Themes["Independent Themes<br/>(Astro / React / Pages)"]
        AdminUI["Universal Dashboard<br/>(@webbios/dashboard + MFE Host)"]
        ExtClients["Mobile / External Clients<br/>& AI / MCP Clients (Planned)"]
    end

    subgraph Core["WebbiOS Core — Standalone Runtime (AGPLv3 · Cloudflare Edge)"]
        direction TB
        Gateway["Core API Kernel (@webbios/api)<br/>Fail-Closed Auth · RBAC · Local Registry<br/>Single API Entry Point (/v1/apps/:slug/*)<br/>Inter-App Broker (/v1/broker/*)"]
        CoreD1[("Core D1<br/>(wb_* & Local Registry)")]
        CoreR2[("Core R2<br/>(Media Storage)")]
        Gateway --- CoreD1
        Gateway --- CoreR2
    end

    subgraph Apps["Independent Business Apps (Zero Core Redeploy)"]
        direction LR
        AppA["Stateful App Worker + MFE<br/>(e.g., CRM)"]
        AppAD1[("App A D1<br/>(Isolated)")]
        AppB["Stateful App Worker + MFE<br/>(e.g., Service Ops)"]
        AppBD1[("App B D1<br/>(Isolated)")]
        AppExt["Optional Extensions<br/>AI Services · Workflows ·<br/>Event Delivery · MCP (Planned)"]
        AppA --- AppAD1
        AppB --- AppBD1
    end

    subgraph ControlPlane["Optional Out-of-Band Control Plane"]
        CP["Release Registry & Signed Distribution<br/>(Never on live business request path)"]
    end

    Themes -->|"HTTPS (Single API)"| Gateway
    AdminUI -->|"HTTPS + MFE"| Gateway
    ExtClients -->|"HTTPS / Scoped Tokens"| Gateway

    Gateway -->|"Authenticated HTTPS +<br/>Short-Lived ES256 JWT"| AppA
    Gateway -->|"Authenticated HTTPS +<br/>Short-Lived ES256 JWT"| AppB
    Gateway -.->|"Planned: Capability Contracts<br/>& CloudEvents"| AppExt
    AppA <-->|"Brokered Contracts"| Gateway
    AppB <-->|"Brokered Contracts"| Gateway

    CP -.->|"Signed Releases (Out-of-Band)<br/>100% Autonomous When Offline"| Core
```

> **Public Architecture & Specifications:**
> Start with **[`ARCHITECTURE.md`](ARCHITECTURE.md)** for the high-level overview (`As-Built` vs `Target / Planned`). Normative public technical specifications live in [`architecture/`](architecture/CORE_ARCHITECTURE.md) and [`AGENTS.md`](AGENTS.md):
> - **`v2.0.0`:** [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md)
> - **`v1.2.0`:** [`CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)
> - **`v1.1.0`:** [`CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md), [`APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md), [`AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md), [`AGENTS.md`](AGENTS.md)
>
> Specifications in `architecture/` define the **Target** modular architecture and do **not** claim full codebase compliance or production readiness for planned capabilities.

### Core Packages (`As-Built`)
1. **Core Kernel**:
   - **`@webbios/api`** (`apps/api`): Cloudflare Worker built with [Hono](https://hono.dev/) for core routing, authentication, RBAC, and platform APIs.
   - **`@webbios/db`** (`packages/db`): Database schema and ORM layer powered by [Drizzle ORM](https://orm.drizzle.team/) for Cloudflare D1.
2. **Dashboard, SDK & Shared Tooling**:
   - **`@webbios/dashboard`** (`apps/dashboard`): Micro-Frontend host admin shell built with Vite, React, and Tailwind CSS.
   - **`@webbios/ui`** (`packages/ui`): Shared UI components for the Dashboard.
   - **`@webbios/sdk`** (`packages/sdk`): TypeScript SDK and middlewares for interacting with WebbiOS Core services.
   - **`@webbios/cli`** (`packages/cli`): Developer CLI and packaging utilities.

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

- **Open Source (Core)** — *Own your platform. Own your data.* WebbiOS Core is open source under AGPLv3 and operates 100% standalone.
- **Edge Native & Cost-Aware** — *Built for the Cloudflare Edge.* Designed to start lean on Cloudflare Free, scale predictably to Workers Paid, and surface transparent resource requirements without surprise billing *(cost disclosure & monitoring: Target)*.
- **Extend Everything** — *Build beyond the Core.* Keep vertical business logic, custom fields, workflows, and independent AI services in decoupled Apps connected through open, versioned capability and event contracts *(Target)*.
- **Global-Ready by Design (Target)** — International standards (`BCP 47`, `ISO 3166`, `ISO 4217`, `ISO 8601`, `IANA TZ`) with `User > Instance > en` language precedence and regional rules isolated in Apps rather than country-specific Core forks.
- **Security & Data Isolation** — Fail-closed authentication, deny-by-default RBAC, short-lived ES256 delegation tokens, and strict per-App D1 data ownership ([`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md)).
- **Version Integrity** — SemVer 2.0.0 with immutable release descriptors and controlled update lifecycles ([`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)).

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
