# WebbiOS Core Architecture Specification

> **STATUS: `v1.0.0 — PENDING ACTIVATION GATE (5/5 REPO ACTIVATION MERGES)`**
> Core Technical Architecture **`v1.0.0`** (staged baseline merged on `main`). **Pending Activation Gate:** Becomes officially effective across the ecosystem only after independent review and completion of all **5/5** repository activation PR merges with final manifest verification. Does not claim target capabilities are already implemented in the current codebase, and does not authorize automatic deployments or breaking changes. Always distinguish **As-Built (Current Codebase)** from **Target Architecture (v1.0.0)** sections below.

---

## 1. Architectural Vision & Core Principles

**WebbiOS** is a **Free-first, Cloudflare-native, Modular Development Platform** licensed under AGPLv3. Its target architecture enables independent applications (Apps) and framework-agnostic frontends (Themes) to run on a minimal Core kernel on Cloudflare Edge without coupling business domains into Core.

### Target Core Principles
1. **Cloudflare-Native & Free-First:** Designed to operate cleanly on Cloudflare Free and Workers Paid tiers using Workers, D1, R2, KV, Pages, Queues, AI, and Vectorize where needed.
2. **Minimal Core Kernel:** Core owns identity, authorization primitives, local installation/resource registries, generic API gateway, installer/reconciler, Core update management, Dashboard host shell, SDK, and shared UI kit. Domain-specific business logic belongs in external Apps, never hardcoded into Core.
3. **App Independence & Zero Core Redeploy:** Installing, updating, disabling, or uninstalling an App must **not** require rebuilding or redeploying the Core API Worker.
4. **API-First & Strict Data Ownership:** Core owns its own D1 database; each stateful App owns an isolated D1 database per instance. Cross-App and Theme-to-Backend communication happens exclusively through versioned APIs.
5. **Frontend-Agnostic Themes:** Public websites and storefronts are independent projects (e.g., Astro on Cloudflare Pages) consuming APIs only — no direct database access and no monolithic visual page builder inside Core.
6. **Control Plane / Runtime Plane Separation:** An optional Control Plane (catalog, immutable release registry, signed artifact distribution, release channels) distributes verified releases, while every installed Core runtime instance operates **100% independently when the Control Plane is offline**.
7. **Security by Design (Fail-Closed):** Fail-closed authentication, deny-by-default authorization, scoped short-lived delegation tokens, no shared signing secrets across services, and non-destructive uninstall with explicit data retention.

---

## 2. Monorepo Structure: As-Built vs Target

### 2.1. As-Built Workspace Inventory (Current Codebase)

| Workspace Path | Package Name | Current Role (`As-Built`) | Target Direction (`v1.0.0` — Target) |
| :--- | :--- | :--- | :--- |
| `apps/api` | `@webbios/api` | Hono Cloudflare Worker exposing admin/public routes, Drizzle D1 access, and static Service Bindings for legacy Apps. | Evolve into Minimal Core API Kernel with Local Registry, Generic App Gateway (`/v1/apps/:slug/*`), and `AppTransport` abstraction. |
| `apps/dashboard` | `@webbios/dashboard` | Vite + React + Tailwind admin shell hosting Module Federation remote apps (`RemoteAppLoader.tsx`) and management pages. | Retain as Universal Dashboard Host with registry-driven version-pinned first-party federation, minimal Theme Manager, and signed release update UI. |
| `apps/storefront-engine` | `webbios-storefront-engine` | Legacy React 19 streaming edge renderer for JSON-based themes via KV cache. | **Legacy / Conditional Retirement:** Preserve active website hosting continuity during platform transitions; retire source code only in a separate later phase after independent frontend migration, dependency audit, and verified rollback readiness. |
| `packages/db` | `@webbios/db` | Drizzle ORM schema (`wb_*` tables: users, roles, permissions, sessions, api_keys, menus, installed_apps, settings, audit_logs, webhooks, media, etc.). | Retain as Core-owned D1 schema; extend with Local Installation Registry, Resource Registry, Operation Journal, and Release Pointer tables. |
| `packages/sdk` | `@webbios/sdk` | TypeScript SDK, API client modules, and Hono auth/RBAC middlewares. | Harden to strict fail-closed auth and DB-independent distributed authorization helpers compatible with isolated App D1 databases. |
| `packages/ui` | `@webbios/ui` | Shared Dashboard UI component library (Tailwind, TipTap, icons, forms). | Retain as canonical Dashboard UI kit with versioned semver compatibility. |
| `packages/storefront-ui` | `@webbios/storefront-ui` | Legacy section renderer components for `storefront-engine`. | **Legacy / Conditional Retirement** alongside `apps/storefront-engine`. |
| `packages/cli` | `@webbios/cli` | Packaging and developer CLI utilities. | Align with 3-layer Manifest validation, artifact hashing, and operator-approved deployment workflows. |
| `packages/config` | `@webbios/config` | Shared workspace configuration. | Retain and align with monorepo standards. |

### 2.2. High-Level Target Architecture

```text
[Independent Themes / Pages]   [Mobile / External Clients]   [Admin Dashboard Host]
             │                              │                           │
             └───────────────► [Core API Worker (@webbios/api)] ◄───────┘
                                • Fail-Closed Auth & Core Identity
                                • Local Installation & Resource Registry (Core D1)
                                • Generic App Gateway (/v1/apps/:slug/*)
                                • AppTransport (Target PoC: Authenticated HTTPS)
                                      │                      │
                         ┌────────────┘                      └────────────┐
                         ▼                                                ▼
             [App A Worker + App A D1]  ◄──(Core Broker API)──►  [App B Worker + App B D1]

[Optional External Control Plane] ──(Immutable Releases + Channel Promotion: DEV / Preview / Stable)──► Operator-Approved Adapter
(Not on business request path; runtime remains 100% functional when Control Plane is offline)
```

---

## 3. Core Architecture Document Map (`v1.0.0 — Pending Activation Gate`)

All public technical specifications for WebbiOS Core live under `architecture/`:

| Document | Scope | Target Status |
| :--- | :--- | :---: |
| [`CORE_ARCHITECTURE.md`](CORE_ARCHITECTURE.md) | System overview, principles, monorepo As-Built vs Target, component boundaries | `v1.0.0 (Pending Activation)` |
| [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](APP_MANIFEST_AND_CONTRACT_SPEC.md) | 3-layer App Manifest, Signed Release Descriptor, Dependency DAG, Inter-App Service Contracts | `v1.0.0 (Pending Activation)` |
| [`APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](APP_RUNTIME_GATEWAY_AND_TRANSPORT.md) | Installer/Reconciler, Module Federation trust boundary, Generic Gateway, `AppTransport` & Transport Profiles | `v1.0.0 (Pending Activation)` |
| [`AUTH_RBAC_AND_DATA_ISOLATION.md`](AUTH_RBAC_AND_DATA_ISOLATION.md) | Fail-closed auth, Centralized Identity / Distributed Authorization, D1 isolation & Migration Engine | `v1.0.0 (Pending Activation)` |
| [`CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](CORE_UPDATE_AND_LIFECYCLE_SPEC.md) | Signed Core releases, compatibility preflight, independent Core/App/Theme lifecycles, rollback & recovery | `v1.0.0 (Pending Activation)` |

---

## 4. Key Gaps Between As-Built and Target

1. **Routing & Transport:** As-Built Core API registers app-specific proxy routes and static Service Bindings in `wrangler.toml`. Target architecture replaces these with a generic registry-driven gateway and an `AppTransport` interface prioritizing Free-first Authenticated HTTPS Custom Domains (pending isolated PoC validation).
2. **Manifest & Integrity:** As-Built packaging emits minimal metadata without dependency locks or artifact digests. Target architecture enforces a 3-layer manifest with `SHA-256` digests and signatures.
3. **Database & Authorization Isolation:** As-Built schemas and SDK authorization helpers assume a shared D1 database. Target architecture enforces per-stateful-App D1 isolation and DB-independent scoped authorization tokens.
4. **Legacy Storefront & Theme Builder:** As-Built Core includes `storefront-engine`, `storefront-ui`, and dashboard Theme Builder scaffolding. Target architecture retains only a minimal Theme Manager (inventory, domain mapping, version, deployment reference, status) and conditionally retires legacy storefront components only after dependent websites are migrated and verified.
5. **Release & Update Coupling:** As-Built update endpoints couple Core schema maintenance with App-specific SQL and implicit resource provisioning. Target architecture separates Core, App, and Theme release lifecycles strictly.

---

## 5. Non-Goals & Constraints

- **No Automatic Production Deployment:** Merging documentation or source code does not authorize automatic production deployment, database migration, or service provisioning.
- **No Unverified Claims:** Transport performance under Free-tier CPU limits, runtime bindings, and full regression behavior remain **unverified** until dedicated PoC and foundation implementation phases are executed and validated.
