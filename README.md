<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/logo-light.png">
    <img alt="WebbiOS Logo" src="./.github/assets/logo-light.png" height="80" style="margin-bottom: 20px;">
  </picture>
  <p><strong>WebbiOS | AI-Native Business Growth Platform</strong></p>
  <p>An open-core platform designed to help businesses build, operate, automate, and grow with AI while retaining control of their data, infrastructure, and digital ecosystem.</p>

  *Read this in other languages: [Tiếng Việt](README.vi.md).*

  <p>
    <a href="https://webbios.dev">Website</a> •
    <a href="https://docs.webbios.dev/">Documentation</a> •
    <a href="https://www.facebook.com/webbios.dev">Facebook Fanpage</a>
  </p>
</div>

---

## 🚀 Overview

**WebbiOS** is an **AI-Native Business Growth Platform** created by **CBC GROUP** — an open-core platform designed to help businesses build, operate, automate, and grow with AI while retaining control of their data, infrastructure, and digital ecosystem.

This repository hosts **WebbiOS Core** (`cbcgroupteam/WebbiOS`), the open-source (**AGPLv3**) standalone kernel and shared platform foundation. WebbiOS follows **Cloudflare First, Not Cloudflare Only**: Cloudflare Edge is the preferred, optimized Free-first reference deployment environment today, while the long-term target architecture supports portable self-hosting on compatible Node.js infrastructure via capability-based provider adapters *(Target / Planned — not yet supported or verified)*.

> **Open-Source & Ecosystem Boundary:** **WebbiOS Core** is open source under **AGPLv3**. Independent Apps and Themes (both first-party commercial portfolios and third-party community/enterprise extensions) may be developed in independent repositories and distributed under separate licenses, subject to applicable licensing obligations.

## 🏗️ Architecture (`As-Built Foundation` vs `Target / Planned`)

WebbiOS Core is organized as a **Monorepo** (`pnpm` + `Turborepo`) separating Core platform primitives from independent Apps and framework-agnostic Themes. For the full architectural walkthrough, sequence diagrams, and planned extensibility contracts, see **[`ARCHITECTURE.md`](ARCHITECTURE.md)**.

### Current Architecture (`As-Built Foundation`)

WebbiOS Core provides the standalone open-core foundation today: fail-closed authentication, RBAC, Local Registry, Single API Entry Point Gateway, Inter-App Broker, isolated per-App D1 databases, and an admin host shell featuring the Timeline (`/`), **AI Workspace** (`/workspace`, backed by the independent **AI Services** App), and optional single-bundle SRI micro-frontends.

```mermaid
flowchart TB
    classDef asbuilt fill:#e8f5e9,stroke:#2e7d32,stroke-width:1.5px,color:#1b5e20
    classDef foundation fill:#e3f2fd,stroke:#1565c0,stroke-width:1.5px,color:#0d47a1

    subgraph Clients["Clients & Independent Frontends (API-Only)"]
        direction LR
        Themes["Independent Themes<br/>(Astro / React / Pages)<br/>[As-Built]"]:::asbuilt
        AdminUI["Universal Dashboard<br/>(@webbios/dashboard + MFE Host)<br/>[As-Built Foundation]"]:::foundation
        ExtClients["Mobile / External Clients<br/>[As-Built]"]:::asbuilt
    end

    subgraph Core["WebbiOS Core — Standalone Runtime (AGPLv3 · Cloudflare Edge)"]
        direction TB
        Gateway["Core API Kernel (@webbios/api)<br/>Fail-Closed Auth · RBAC · Local Registry<br/>Single API Entry Point (/v1/apps/:slug/*)<br/>Inter-App Broker (/v1/broker/*)<br/>[As-Built Foundation]"]:::foundation
        CoreD1[("Core D1<br/>(wb_* & Local Registry)<br/>[As-Built]")]:::asbuilt
        CoreR2[("Core R2<br/>(Media Storage)<br/>[As-Built]")]:::asbuilt
        Gateway --- CoreD1
        Gateway --- CoreR2
    end

    subgraph Apps["Independent Business Apps (Isolated Per-App D1)"]
        direction LR
        AppA["Business App Worker + Optional MFE<br/>(e.g., Catalog / CRM)<br/>[As-Built Foundation]"]:::foundation
        AppAD1[("App A D1 (Isolated)<br/>[As-Built Foundation]")]:::foundation
        AppB["Business App Worker + Optional MFE<br/>(e.g., Service Ops)<br/>[As-Built Foundation]"]:::foundation
        AppBD1[("App B D1 (Isolated)<br/>[As-Built Foundation]")]:::foundation
        AppA --- AppAD1
        AppB --- AppBD1
    end

    subgraph ControlPlane["Optional Out-of-Band Control Plane"]
        CP["Release Registry & Signed Distribution<br/>(Never on live business request path)<br/>[As-Built Foundation]"]:::foundation
    end

    Themes -->|"Runtime HTTPS (Single API)"| Gateway
    AdminUI -->|"Runtime HTTPS + MFE"| Gateway
    ExtClients -->|"Runtime HTTPS / Scoped Tokens"| Gateway

    Gateway -->|"Runtime: Authenticated HTTPS +<br/>Short-Lived ES256 JWT"| AppA
    Gateway -->|"Runtime: Authenticated HTTPS +<br/>Short-Lived ES256 JWT"| AppB
    AppA <-->|"Runtime: Brokered Contracts"| Gateway
    AppB <-->|"Runtime: Brokered Contracts"| Gateway

    CP -.->|"Out-of-Band Signed Releases<br/>(100% Autonomous When Offline)"| Core
```

### Planned Experience (`Target / Planned`) — One Workspace for Everyday Tasks

In the planned AI-native experience, users describe the outcome they want in one workspace that brings relevant records and tools into the conversation. Users can always edit directly without AI inference, compare proposed changes, and explicitly decide when to publish.

For example, from draft to published article: ask for a first draft, select a paragraph to revise and compare the suggested wording, save the article, reopen it later without AI, preview the exact revision, and explicitly approve before publishing.

```mermaid
flowchart LR
    classDef foundation fill:#e3f2fd,stroke:#1565c0,stroke-width:1.5px,color:#0d47a1
    classDef planned fill:#fff8e1,stroke:#ef6c00,stroke-width:1.5px,stroke-dasharray:5 5,color:#e65100

    User["User<br/>(Chat · Direct Edit · Review)<br/>[Target / Planned]"]:::planned
    Workspace["AI Workspace + Reusable Views<br/>& Specialist Editors<br/>(Direct Actions Without AI)<br/>[Target / Planned]"]:::planned
    CoreGW["WebbiOS Core Gateway & Broker<br/>Fail-Closed Auth · RBAC · Audit<br/>[As-Built Foundation]"]:::foundation
    AISvc["Optional Independent AI Services<br/>Provider Choice · Cost Limits · MCP<br/>(Zero Mandatory Core AI)<br/>[Target / Planned]"]:::planned
    Apps["Business Apps (Source of Truth)<br/>Canonical Records · Revisions · Approval<br/>[As-Built Foundation + Planned]"]:::foundation
    PublicSite["Independent Websites / Themes<br/>(Published Revisions Only)<br/>[As-Built + Planned]"]:::foundation

    User --> Workspace
    Workspace -.->|"Planned: Direct API &<br/>Scoped Actions"| CoreGW
    CoreGW -.->|"Planned: Optional AI<br/>Interpretation & Suggestions"| AISvc
    CoreGW -->|"Authorized HTTPS +<br/>ES256 Delegation JWT"| Apps
    PublicSite -->|"Published-Only Public API"| CoreGW
```

> **Diagram Legend:** Green `[As-Built]` = implemented; Blue `[As-Built Foundation]` = verified in code and controlled lifecycle (public self-service onboarding activation and full multi-app MFE independence remain deferred/pending); Amber dashed `[Target / Planned]` = planned architecture, not yet implemented (AI Workspace, Independent AI Services, reusable embedded views, provider choice, voice, MCP, Hybrid Events, Open 3-Channel Distribution, Node.js Portability). Solid arrows (`-->`) = runtime request path; dashed arrows (`-.->`) = out-of-band release distribution or planned future paths.

> **Public Architecture & Specifications:**
> Start with **[`ARCHITECTURE.md`](ARCHITECTURE.md)** for the high-level overview (`As-Built` vs `Target / Planned`). Normative public technical specifications live in [`architecture/`](architecture/CORE_ARCHITECTURE.md) and [`AGENTS.md`](AGENTS.md):
> - **`v2.0.0`:** [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md)
> - **`v1.2.1`:** [`CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md) *(effective upon completed maintainer integration & verification)*
> - **`v1.1.2`:** [`CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md) *(effective upon completed maintainer integration & verification)*
> - **`v1.1.1`:** [`APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md) *(effective upon completed maintainer integration & verification)*
> - **`v1.1.0`:** [`AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md), [`AGENTS.md`](AGENTS.md)
>
> Specifications in `architecture/` distinguish **As-Built** reality from **Target** architecture and do **not** claim public production readiness for planned or deferred capabilities.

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

- **Open Core & Customer Ownership** — *Own your data, infrastructure, and ecosystem.* WebbiOS Core is open source under AGPLv3 and operates 100% standalone; customers retain control of their data and instances, while independent Apps and Themes follow their respective licenses.
- **Cloudflare First, Not Cloudflare Only & Cost-Aware** — *Optimized for Cloudflare Edge, designed for portability.* Starts lean on Cloudflare Free, scales predictably to Workers Paid, and surfaces transparent resource requirements without surprise billing *(cost disclosure & monitoring: Target; portable Node.js self-hosting via capability adapters: Target / Roadmap — not yet supported or verified)*.
- **AI-Native & Open Extension Ecosystem (Target)** — Keep Core minimal while enabling independent AI services/apps/workflows (with human oversight and customer provider choice: BYOK, commercial, or self-hosted), hybrid events, app-owned custom fields, and open three-channel signed distribution (voluntary Official Marketplace, external registries, or direct signed packages — zero unsigned bypasses).
- **Global-Ready by Design (Target)** — International standards (`BCP 47`, `ISO 3166`, `ISO 4217`, `ISO 8601`, `IANA TZ`) with `User > Instance > en` language precedence and regional rules isolated in Apps rather than country-specific Core forks.
- **Security, Data Isolation & Lifecycle (As-Built Foundation / Target)** — Fail-closed authentication, deny-by-default RBAC, short-lived ES256 delegation tokens, strict per-App D1 isolation, Unified App Store, Dynamic App Navigation, per-instance Dedicated Executor, and SemVer 2.0.0 signed immutable release descriptors ([`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md), [`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)).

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
