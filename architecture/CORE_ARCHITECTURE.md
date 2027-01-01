# WebbiOS Core Architecture Specification

> **STATUS: `v1.1.2 — OFFICIAL — EFFECTIVE UPON COMPLETED MAINTAINER INTEGRATION & VERIFICATION`** *(Supersedes `v1.1.1 — OFFICIAL — EFFECTIVE` upon completed maintainer integration & verification; reconciles As-Built lifecycle, Unified App Store, Dynamic App Navigation, Free Domain transport parity, official brand positioning, and Cloudflare-First portability direction without altering normative Core kernel contracts.)*
> Does not claim target capabilities are already implemented in the current codebase, and does not authorize automatic deployments, releases, migrations, or breaking changes. Always distinguish **As-Built (Current Codebase)** from **Target Architecture** sections below.

---

## 1. Architectural Vision & Core Principles

**WebbiOS** — **AI-Native Business Growth Platform** — is *an open-core platform designed to help businesses build, operate, automate, and grow with AI while retaining control of their data, infrastructure, and digital ecosystem.* Its standalone Core kernel (`cbcgroupteam/WebbiOS`) is licensed under **AGPLv3**, optimized for Cloudflare Edge (**Cloudflare First, Not Cloudflare Only**), and enables independent Apps and framework-agnostic Themes to run without coupling business domains into Core.

### Target Core Principles
1. **Cloudflare First, Not Cloudflare Only & Free-First:** Optimized for Cloudflare Free and Workers Paid tiers using Workers, D1, R2, KV, Pages, Queues, and Workflows where needed (zero default dependency on Workers for Platforms). Long-term target architecture separates portable business logic from provider-specific concerns via capability-based infrastructure contracts and provider adapters targeting portable Node.js self-hosting *(Target / Planned — not yet supported or verified)*.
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
| `apps/api` | `@webbios/api` | Hono Cloudflare Worker exposing admin/public routes, Drizzle D1 access, Local Registry, Generic App Gateway, and Broker primitives. | Evolve into Minimal Core API Kernel with full registry-driven Gateway (`/v1/apps/:slug/*`) and `AppTransport` abstraction. |
| `apps/dashboard` | `@webbios/dashboard` | Vite + React + Tailwind admin shell hosting the Timeline (`/`), AI Workspace (`/workspace`), Settings > AI, single-bundle SRI micro-frontend App host (`RemoteAppLoader.tsx`), File Manager, and signed update/management pages. | Retain under **Admin UI Design Freeze** (no unsolicited redesign); evolve logic/API/security for registry-driven version-pinned first-party federation, minimal Theme Manager, File Manager, AI Workspace, and signed release update UI. |
| `packages/db` | `@webbios/db` | Drizzle ORM schema (`wb_*` tables: users, roles, permissions, sessions, api_keys, menus, installed_apps, settings, audit_logs, webhooks, media, foundation registry/keys/replay). | Retain as Core-owned D1 schema with Local Installation Registry, Resource Registry, Operation Journal, and Release Pointer tables. |
| `packages/sdk` | `@webbios/sdk` | TypeScript SDK, API client modules, shared schemas (`@webbios/sdk/schemas`), and Hono auth/RBAC/delegation middlewares (`@webbios/sdk/server`). | Harden to strict fail-closed auth and DB-independent distributed authorization helpers compatible with isolated App D1 databases. |
| `packages/ui` | `@webbios/ui` | Shared Dashboard UI component library (Tailwind, TipTap, icons, forms). | Retain as canonical Dashboard UI kit with versioned semver compatibility. |
| `packages/cli` | `@webbios/cli` | Packaging and developer CLI utilities (`webbi`). | Align with 3-layer Manifest validation, artifact hashing, and operator-approved deployment workflows. |

*(Historical note: Legacy `apps/storefront-engine`, `packages/storefront-ui`, and empty stub `packages/config` were removed from the Core repository in `WB-CLEANUP-01` and `WB-CLEAN-01`.)*

### 2.2. High-Level Target Architecture

```text
[Independent Themes / Pages]   [Mobile / External Clients]   [Admin Dashboard Host]
             │                              │                           │
             └───────────────► [Core API Worker (@webbios/api)] ◄───────┘
                                • Fail-Closed Auth & Core Identity
                                • Local Installation & Resource Registry (Core D1)
                                • Generic App Gateway (/v1/apps/:slug/*)
                                • AppTransport (Authenticated HTTPS Custom Domains)
                                      │                      │
                         ┌────────────┘                      └────────────┐
                         ▼                                                ▼
             [App A Worker + App A D1]  ◄──(Core Broker API)──►  [App B Worker + App B D1]

[Optional External Control Plane] ──(Immutable Releases + Channel Promotion: DEV / Preview / Stable)──► Operator-Approved Adapter
(Not on business request path; runtime remains 100% functional when Control Plane is offline)
```

---

## 3. Core Architecture Document Map (Overall Baseline `v1.1.0 — OFFICIAL — EFFECTIVE`)

All public technical specifications for WebbiOS Core live under `architecture/` (individual documents carry their own effective revisions):

| Document | Scope | Status |
| :--- | :--- | :---: |
| [`CORE_ARCHITECTURE.md`](CORE_ARCHITECTURE.md) | System overview, evolutionary principles, monorepo As-Built vs Target, component boundaries | `v1.1.2 — OFFICIAL — EFFECTIVE UPON INTEGRATION` |
| [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](APP_MANIFEST_AND_CONTRACT_SPEC.md) | 3-layer App Manifest, Signed Release Descriptor, Dependency DAG, Inter-App Service Contracts | `v2.0.0 — OFFICIAL — EFFECTIVE` (`07/12/2026`) |
| [`APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](APP_RUNTIME_GATEWAY_AND_TRANSPORT.md) | Installer/Reconciler, Module Federation trust boundary, Single API Entry Point Gateway, `AppTransport` | `v1.1.1 — OFFICIAL — EFFECTIVE UPON INTEGRATION` |
| [`AUTH_RBAC_AND_DATA_ISOLATION.md`](AUTH_RBAC_AND_DATA_ISOLATION.md) | Fail-closed auth, Centralized Identity / Distributed Authorization, D1 isolation & Migration Engine | `v1.1.0 — OFFICIAL — EFFECTIVE` (`07/12/2026`) |
| [`CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](CORE_UPDATE_AND_LIFECYCLE_SPEC.md) | Signed Core releases, Version Integrity (SemVer 2.0.0), Rapid App/Theme loop, lifecycles & recovery | `v1.2.1 — OFFICIAL — EFFECTIVE UPON INTEGRATION` |

---

## 4. Key Gaps Between As-Built and Target *(Reconciled against `main`)*

> For a high-level visual overview of the current system and planned open extension directions (independent AI services, hybrid events, app-owned custom fields, cost-aware resource disclosure, and global-ready contracts), see [`../ARCHITECTURE.md`](../ARCHITECTURE.md).

1. **Routing, Transport & Navigation (`As-Built Foundation` Verified in Private Pilot; Full Public Ecosystem `Target`):** As-Built Core API (`apps/api`) implements the registry-driven Generic App Gateway (`/v1/apps/:slug/*`, `/v1/public/apps/:slug/*`, `/v1/public/jwks`), Core Inter-App Broker (`/v1/broker/*`), both `https-custom-domain` and `workers-dev-account-bound` Free Domain transport profiles (zero static Service Bindings in `apps/api/wrangler.toml`), and RBAC-gated Dynamic App Navigation (`@webbios/dashboard` Unified App Store & sidebar builder). Full multi-App MFE independence verification and public onboarding activation remain deferred/pending.
2. **Manifest & Integrity (`As-Built` v2 Validation Implemented; Full Ecosystem Adoption `Target`):** Core validates Source Manifest `v2.0.0` routes, scopes, and broker grants; legacy prototype Apps still require migration from v1/shared-D1 patterns to signed Layer 2A/2B immutable releases.
3. **Database & Authorization Isolation (`As-Built` Foundation Implemented; Legacy Extraction Pending):** Core implements ES256 delegation tokens (`<= 60s`) and Local Registry tables (`foundation-schema.ts`) supporting isolated per-App D1 databases. Legacy SDK domain modules (`crm`, `products`) and legacy Core `ai` / `chatbot` / `rag` tables and routes still reside inside Core pending scheduled extraction into independent Apps.
4. **Legacy Storefront & Theme Builder:** Legacy `apps/storefront-engine`, `packages/storefront-ui`, and empty `packages/config` have already been removed from Core. `apps/dashboard/src/pages/themes/ThemeBuilderPage.tsx` still remains in the Dashboard codebase and is scheduled for cleanup in favor of the minimal Theme Manager.
5. **Events, Webhooks & Open Extensions (`Target / Planned`):** As-Built `apps/api/src/routes/admin/webhooks.ts` is CRUD-only (`wb_webhooks`) with zero event bus or signed delivery worker. Planned open extension contracts cover Hybrid Events (`CloudEvents`, `AsyncAPI`, App-owned transactional outbox), App-owned JSON Schema-validated Custom Fields, Independent AI Services & MCP adapters, Cost-Aware resource disclosure, and Global-Ready locale/regional contracts — all keeping Core minimal and standalone under AGPLv3.
6. **Release & Update Coupling:** Core, App, and Theme release lifecycles are architecturally separated via signed descriptors and operator-controlled Admin UI updates; remaining legacy update/migration paths continue to be hardened incrementally.

---

## 5. Non-Goals & Constraints

- **No Automatic Production Deployment:** Merging documentation or source code does not authorize automatic production deployment, database migration, or service provisioning.
- **No Unverified Claims:** Live multi-App runtime performance under Free-tier CPU limits, production SLA behavior, and full end-to-end MFE independence remain **unverified** until dedicated readiness and verification gates are completed.

---

## 6. Target Addendum — Minimum Core Support for AI Workspace (`OFFICIAL — EFFECTIVE UPON COMPLETED MAINTAINER INTEGRATION & VERIFICATION`)

> **STATUS: `TARGET ADDENDUM — EFFECTIVE UPON COMPLETED MAINTAINER INTEGRATION & VERIFICATION (NOT YET IMPLEMENTED)`.** The effective Core baseline (`v1.1.2`) in Sections 1–5 remains authoritative until completed integration and verification. This addendum specifies the **minimum** target Core extensions required to support a unified AI Workspace while preserving **Zero Mandatory Core AI**, **Minimal Core**, and **Admin UI Design Freeze**. No runtime implementation or UI Freeze exception is authorized by this section.

### 6.1. Reuse-First Foundation (Zero Core Rewrite Required)
Existing `As-Built Foundation` primitives are reused directly without modification:
- Fail-closed authentication, RBAC, Local Registry, Generic App Gateway (`/v1/apps/:slug/*`, `/v1/public/apps/:slug/*`), and Inter-App Broker (`/v1/broker/*`).
- Short-lived `ES256` delegation JWTs (`<= 60s`), `core.audit.v1` audit sink, and isolated per-App D1 databases.
- Manifest `v2.0.0` optional `frontend` declaration and empty `menus: []` support for headless/API-first Apps (no Manifest `v3.0.0` bump required).

### 6.2. Minimum Proposed Core Extensions (Strictly Bounded)
1. **Read-Only Capability Discovery Endpoint (`GET /v1/admin/workspace/capabilities` — Proposed):**
   - Returns installed, active Apps' declared routes, permissions, and optional UI/capability metadata **pre-filtered by the caller's fail-closed RBAC permissions**.
   - Enables the Workspace and optional Independent AI Services to discover allowed capabilities without hardcoding App routes or escalating privileges.
2. **Optional Audit Attribution Metadata on `core.audit.v1` (Proposed):**
   - Extends `core.audit.v1` event metadata with optional attribution fields (`ai_assisted?: boolean`, `agent_service_slug?: string`, `approval_revision_id?: string`, `approval_content_sha256?: string`) while keeping the authenticated human principal (`sub`) mandatory and unchanged.
3. **Thin Workspace Shell Entry Point in `@webbios/dashboard` (Proposed — Requires Separate `Admin UI Design Freeze` Exception):**
   - Hosts a small shared component set (conversation pane, deterministic diff/compare card, explicit approval confirmation card) and hands off to specialist editors or existing App screens.
   - **Direct Operation Without Inference:** Essential administration, record editing, saving, reopening, previewing, approving, publishing, correcting, and withdrawing must remain fully operable with zero AI inference.
   - **Agent Runtime & Model Logic Strictly Outside Core:** Model Gateway, prompt assembly, token/cost limits, provider credentials, and agent orchestration belong strictly in optional Independent AI Services — never inside `@webbios/api` or `@webbios/db`.

### 6.3. Explicitly Deferred Beyond Minimum Phase 1
- Embedded multi-App third-party MFE component views (`MfeHostBridgeV2`; current `single-bundle-sri v1.0.0` mounts full-page first-party App roots only).
- Full MCP server/client protocol surface, realtime voice streaming, general workflow automation engine, and full visual workspace builders.
