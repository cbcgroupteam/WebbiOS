# WebbiOS Core Architecture Specification

> **STATUS: `v1.1.0 — OFFICIAL — EFFECTIVE` (Effective `06/12/2026`)**
> Core Technical Architecture **`v1.1.0`** — officially effective across the ecosystem as the **Target Architecture** specification (superseding `v1.0.0` preserved at `main` commit `f6e87a5ff318e98adc673ee534510a2f3bb41325`, `05/12/2026`).
> Does not claim target capabilities are already implemented in the current codebase, and does not authorize automatic deployments, releases, migrations, or breaking changes. Always distinguish **As-Built (Current Codebase)** from **Target Architecture** sections below.

---

## 1. Architectural Vision & Core Principles

**WebbiOS** is a **Free-first, Cloudflare-native, Modular Development Platform** licensed under AGPLv3. Its target architecture enables independent applications (Apps) and framework-agnostic frontends (Themes) to run on a minimal Core kernel on Cloudflare Edge without coupling business domains into Core.

### Target Core Principles
1. **Cloudflare-Native & Free-First:** Designed to operate cleanly on Cloudflare Free and Workers Paid tiers using Workers, D1, R2, KV, Pages, Queues, AI, and Vectorize where needed; no default dependency on Workers for Platforms (WfP).
2. **Minimal Core & Zero Business Logic:** Core owns essential platform primitives only — identity, RBAC, local installation/resource registries, generic API gateway, App/Core lifecycle and update management, File Manager, Dashboard host shell, SDK, and shared UI kit. Domain-specific business logic belongs in external Apps, never hardcoded into Core.
3. **Reuse-First, Rewrite-Last & Evolutionary Development:** Inherit existing Core capabilities (such as Admin UI, File Manager, Core Update, and App Update — *runtime quality subject to dedicated audit, not assumed verified*) through structured **`KEEP / FIX / REFACTOR / REMOVE`** assessment rather than defaulting to a full rewrite. Prioritize simplicity and anti-overengineering.
4. **Admin UI Design Freeze:** Existing Admin UI visual design is frozen by default; scoped logic, API, and security fixes are allowed under approved tasks, while unsolicited UI redesigns are out of scope.
5. **App-First, App Independence & Zero Core Redeploy:** Business capabilities live in independent Apps. Installing, updating, disabling, or uninstalling an App must **not** require rebuilding or redeploying the Core API Worker.
6. **Single API Entry Point & Strict Data Ownership:** Each instance exposes **one official API hostname** (e.g., `api.example.com`) through the Core API Gateway for both Core and Apps; App Worker technical hostnames are internal gateway targets only, never client-facing APIs. Core owns its own D1 database; each stateful App owns an isolated D1 database per instance.
7. **Frontend-Agnostic Themes & Website-First Independence:** Public websites and storefronts are independent projects consuming APIs only — no direct database access and no monolithic visual page builder inside Core. Framework selection follows survey rather than upfront lock-in.
8. **Control Plane / Runtime Plane Separation:** A minimal external Control Plane (catalog, immutable release registry, signed artifact distribution, release channels — no default commercial marketplace or auto-CI/CD) distributes verified releases, while every installed Core runtime instance operates **100% independently when the Control Plane is offline**.
9. **Developer Experience First, Automated Safety & Version Integrity:** Support rapid first-party App/Theme iteration backed by automated essential checks (build, manifest, compatibility, integrity, permissions, migrations, readiness/smoke, data retention/recovery), proportional isolated testing for high-risk or live-data changes, and strict SemVer 2.0.0 Version Integrity.
10. **Security by Design (Fail-Closed):** Fail-closed authentication, deny-by-default authorization, scoped short-lived delegation tokens (including on public App routes), no shared signing secrets across services, and non-destructive uninstall with explicit data retention.

---

## 2. Monorepo Structure: As-Built vs Target

### 2.1. As-Built Workspace Inventory (Current Codebase)

| Workspace Path | Package Name | Current Role (`As-Built`) | Target Direction (`v1.0.0` — Target) |
| :--- | :--- | :--- | :--- |
| `apps/api` | `@webbios/api` | Hono Cloudflare Worker exposing admin/public routes, Drizzle D1 access, and static Service Bindings for legacy Apps. | Evolve into Minimal Core API Kernel with Local Registry, Generic App Gateway (`/v1/apps/:slug/*`), and `AppTransport` abstraction. |
| `apps/dashboard` | `@webbios/dashboard` | Vite + React + Tailwind admin shell hosting Module Federation remote apps (`RemoteAppLoader.tsx`), File Manager, and update/management pages *(runtime quality pending audit)*. | Retain under **Admin UI Design Freeze** (no unsolicited redesign); evolve logic/API/security for registry-driven version-pinned first-party federation, minimal Theme Manager, File Manager, and signed release update UI. |
| `apps/storefront-engine` | `webbios-storefront-engine` | Legacy React 19 streaming edge renderer for JSON-based themes via KV cache. | **Legacy / Conditional Source Cleanup:** Preserve active website hosting continuity first; remove source code only after independent websites are accepted, a full dependency audit confirms zero remaining dependency, and maintainers approve cleanup *(distinct from separate legacy infrastructure/data retirement)*. |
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

## 3. Core Architecture Document Map (Overall Baseline `v1.1.0 — OFFICIAL — EFFECTIVE`)

All public technical specifications for WebbiOS Core live under `architecture/` (individual document revisions reflect unchanged `v1.0.0` vs updated `v1.1.0` specifications):

| Document | Scope | Status |
| :--- | :--- | :---: |
| [`CORE_ARCHITECTURE.md`](CORE_ARCHITECTURE.md) | System overview, evolutionary principles, monorepo As-Built vs Target, component boundaries | `v1.1.0 — OFFICIAL — EFFECTIVE` (`06/12/2026`) |
| [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](APP_MANIFEST_AND_CONTRACT_SPEC.md) | 3-layer App Manifest, Signed Release Descriptor, Dependency DAG, Inter-App Service Contracts | `v1.0.0 — OFFICIAL — EFFECTIVE` (`05/12/2026`) |
| [`APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](APP_RUNTIME_GATEWAY_AND_TRANSPORT.md) | Installer/Reconciler, Module Federation trust boundary, Single API Entry Point Gateway, `AppTransport` | `v1.1.0 — OFFICIAL — EFFECTIVE` (`06/12/2026`) |
| [`AUTH_RBAC_AND_DATA_ISOLATION.md`](AUTH_RBAC_AND_DATA_ISOLATION.md) | Fail-closed auth, Centralized Identity / Distributed Authorization, D1 isolation & Migration Engine | `v1.0.0 — OFFICIAL — EFFECTIVE` (`05/12/2026`) |
| [`CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](CORE_UPDATE_AND_LIFECYCLE_SPEC.md) | Signed Core releases, Version Integrity (SemVer 2.0.0), Rapid App/Theme loop, lifecycles & recovery | `v1.1.0 — OFFICIAL — EFFECTIVE` (`06/12/2026`) |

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
