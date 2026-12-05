<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/logo-light.png">
    <img alt="WebbiOS Logo" src="./.github/assets/logo-light.png" height="80" style="margin-bottom: 20px;">
  </picture>
  <p><strong>WebbiOS | Open-Source Development Platform on Cloudflare</strong></p>
  <p>A complete, ready-to-use platform for building websites, applications, and internal management systems on Cloudflare's edge network. Built by CBC GROUP, shared with the community.</p>

  *Read this in other languages: [Tiếng Việt](README.vi.md).*

  <p>
    <a href="https://webbios.dev">Website</a> •
    <a href="https://docs.webbios.dev/">Documentation</a> •
    <a href="https://www.facebook.com/webbios.dev">Facebook Fanpage</a>
  </p>
</div>

---

## 🚀 Overview

**WebbiOS is a complete, production-ready development platform built and operated internally at CBC GROUP.**

Born from real-world engineering and infrastructure needs at CBC GROUP, WebbiOS was developed to power our entire internal and product ecosystem — from our corporate website (`cbcgroup.vn`) and e-commerce storefront (`coolmom.vn`), to mobile app backends, internal CRMs, marketing automation, and complex ERP systems. From day one, our engineering standards were strict: maximum performance, effortless scalability, strong security, and full ownership of both source code and data — all while keeping infrastructure costs as close to zero as possible.

After evaluating numerous commercial SaaS products and open-source alternatives, we found a persistent gap: capable solutions were prohibitively expensive, while affordable options lacked flexibility and scalability. Discovering Cloudflare's serverless edge ecosystem (Workers, D1, R2, KV, Queues, AI, and Cache API) gave us the ideal foundation to solve these challenges cleanly and sustainably.

Built 100% on Cloudflare's infrastructure, WebbiOS has proven itself in daily production at CBC GROUP — removing the burden of server operations, optimizing costs, and letting our engineering team focus completely on building great products and serving customers.

**Today, WebbiOS is a complete codebase that anyone can freely clone, deploy, and use right away.** We are open-sourcing WebbiOS to give back to the developer community, spread positive values, and invite developers everywhere to join us in building and refining an optimal open-source platform on Cloudflare.

## 🏗️ Architecture

WebbiOS is architected as a **Monorepo** (managed by `pnpm` and `Turborepo`) separating the Core Kernel from independent Apps and framework-agnostic Themes.

> **As-Built vs Target Architecture (`v1.0.0 — Pending Activation`):**
> Detailed Core technical specifications live in [`architecture/CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md) (plus [`AGENTS.md`](AGENTS.md)). Note that `architecture/` describes the **Target** modular architecture (`v1.0.0`, pending full multi-repository activation); items under `architecture/` are directional specifications and are **not** yet fully implemented in the current codebase.

### Core Layers (`As-Built` Packages)
1. **Core Kernel (Layer 1)**: The central nervous system of WebbiOS.
   - **`@webbios/api`**: A Cloudflare Worker built with [Hono](https://hono.dev/) handling routing, authentication, RBAC, and core platform APIs.
   - **`@webbios/db`**: Database ORM layer powered by [Drizzle ORM](https://orm.drizzle.team/), interacting natively with Cloudflare D1.
2. **Dashboard, SDK & Shared UI**:
   - **`@webbios/dashboard`**: A Micro-Frontend host dashboard built with Vite, React, and Tailwind CSS.
   - **`@webbios/ui`**: Internal UI components for the dashboard.
   - **`@webbios/sdk`**: Strongly typed TypeScript SDK and middlewares to interact with WebbiOS core services.
   - **`@webbios/cli`**: Developer packaging and CLI utilities.
3. **Legacy Storefront Components (Preserved for Active Site Continuity)**:
   - **`@webbios/storefront-engine`**: Legacy React 19 Server Streaming edge renderer (`renderToReadableStream`) for JSON-driven themes.
   - **`@webbios/storefront-ui`**: Legacy storefront section components *(new public sites target independent API-only frontends such as Astro on Cloudflare Pages; legacy components remain preserved while existing sites depend on them)*.

### Technologies
- **Compute**: Cloudflare Workers (and Cloudflare Pages for independent frontends)
- **Database**: Cloudflare D1 (SQLite)
- **Object Storage**: Cloudflare R2
- **Caching**: Cloudflare KV & Worker Cache API
- **Frameworks**: React 19, Vite, Hono, Tailwind CSS
- **Tooling**: TypeScript, pnpm, Turborepo

## 💎 The Platform

Built for Cloudflare Edge with four modular pillars:

1. **The Kernel API**: Headless API gateway and Core registry running on Cloudflare Edge with D1 and KV Cache.
2. **Universal Dashboard**: Admin host shell with RBAC, Custom Domains, App/Theme management, and update workflows.
3. **Themes (Independent & API-Only)**: Independent presentation frontends (such as Astro on Cloudflare Pages) consuming versioned APIs, managed via a minimal Theme Manager *(replacing monolithic visual Theme Builder direction; legacy JSON storefront engine retained only for active site continuity)*.
4. **Apps (Independent Modules)**: Micro-Frontend UI modules paired with independent App Workers and isolated D1 databases (target specification in [`architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md)).

## ✨ Key Features

### Core Platform & Security
- **Role-Based Access Control**: Granular role and permission management.
- **Custom Domains & SSL**: Edge domain mapping with TLS provisioning.
- **API Keys Management**: Generate and manage hashed API keys for integrations.
- **Core & App Update Workflows**: Versioned update management UI and release metadata *(signed immutable release lifecycle target specified in [`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md))*.
- **Global Edge Network**: Runs across Cloudflare's global edge network.
- **Auto-Scaling**: Serverless Worker execution without manual VM scaling.

### Developer Experience
- **Serverless Database**: Powered by Cloudflare D1 (SQLite).
- **Edge Native Logic**: Run TypeScript logic directly on Cloudflare Workers.
- **Real-time Webhooks**: Subscribe to system events for external integrations.
- **Micro-Frontends**: Load independent app modules into the dashboard host.
- **Multi-Tier Caching**: Caching support utilizing KV, Memory, and Edge Cache API.
- **Cloudflare Bindings**: Native integration with R2 storage, Queues, Workers AI, and Vectorize.

### Content & Management
- **API-First Headless Delivery**: Decoupled APIs allowing independent websites, apps, and external clients to consume backend services.
- **Built-in Content & Media Management**: Manage pages, media assets, and system settings from the Dashboard.
- **App/Theme Manager**: Manage installed apps and theme inventory from the control panel.
- **Global Multi-Language**: Internationalization (i18n) covering Dashboard, Apps, and Settings across 11+ languages.

## 📦 Getting Started

### Prerequisites
- Node.js (v20+)
- pnpm (v9+)
- A Cloudflare account

### Installation

1. **Clone the repository:**
   ```bash
   git clone https://github.com/cbcgroupteam/webbios.git
   cd webbios
   ```

2. **Install dependencies:**
   ```bash
   pnpm install
   ```

3. **Configure Environment:**
   Copy `.env.example` to `.env.dev` and fill in your Cloudflare credentials.

4. **Run Locally:**
   ```bash
   pnpm run dev
   ```

Check the [Documentation](https://docs.webbios.dev) and the target architecture specifications under [`architecture/`](architecture/CORE_ARCHITECTURE.md) (`v1.0.0 — Pending Activation`) for technical details.

## 🤝 Contributing

We welcome contributions from the community! Whether you want to fix a bug, improve documentation, or build a new feature, please check our [GitHub Issues](https://github.com/cbcgroupteam/webbios/issues) or create a Pull Request.

1. Fork the repository
2. Create a new branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'feat: add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## 📄 License

WebbiOS is open-source software licensed under the **AGPLv3**. See the `LICENSE` file for more details.
