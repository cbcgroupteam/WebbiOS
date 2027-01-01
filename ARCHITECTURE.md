# WebbiOS Architecture Overview

> **Document Status:** `v1.1.0 — OFFICIAL — EFFECTIVE UPON COMPLETED MAINTAINER INTEGRATION & VERIFICATION` *(Public Architecture Overview aligned with WebbiOS Core public technical specifications under [`architecture/`](architecture/CORE_ARCHITECTURE.md); supersedes `v1.0.0 — OFFICIAL — EFFECTIVE` upon completed maintainer integration & verification. Clearly separates **As-Built**, **As-Built Foundation**, and **Target / Planned** capabilities. Does not claim public production readiness for planned, deferred, or unverified capabilities.)*

**WebbiOS** — **AI-Native Business Growth Platform** — is *an open-core platform designed to help businesses build, operate, automate, and grow with AI while retaining control of their data, infrastructure, and digital ecosystem.* It is built around five foundational engineering principles:

- **Minimal Core & Zero Business Logic:** Core provides platform primitives only (identity, RBAC, local registry, generic API gateway, inter-app broker, file storage, dashboard host with Unified App Store & Dynamic App Navigation, SDK, UI kit). Vertical business domains live in independent Apps.
- **Standalone & Runtime-Autonomous:** Every WebbiOS instance runs independently on customer-owned resources (including its own dedicated per-instance Executor and encrypted OAuth Vault) with **full ownership and control of instance data** and **AGPLv3 open-source access and self-hosting freedom for WebbiOS Core** (independent Apps and Themes remain governed by their respective licenses). Optional out-of-band release distribution services are never on the live business request path.
- **AI-Native & Open Extension Ecosystem (`As-Built` AI Workspace & AI Services / `Target` Agents, MCP & AI App Actions):** AI Workspace (`/workspace`), Timeline (`/`), and the independent **AI Services** App (five providers, chat, pictures, encrypted keys, spending limits) are implemented today while keeping Core minimal. Autonomous agents, MCP adapters, AI calls into Business Apps, hybrid events, app-owned custom fields, and three-channel open signed distribution remain `Target / Planned`.
- **Cloudflare First, Not Cloudflare Only (`Target / Planned`):** Cloudflare Edge is the preferred, optimized Free-first reference deployment environment today. Long-term target architecture separates portable business logic from provider-specific concerns via capability-based infrastructure contracts and provider adapters to support portable Node.js self-hosting *(not currently supported or verified)*.
- **Free-First & Cost-Aware:** Engineered to start lean on Cloudflare Free and scale predictably to Workers Paid only when workload demands justify it.

---

## 1. High-Level System Architecture (`As-Built Foundation` vs `Target / Planned`)

### 1.1. Current System Architecture (`As-Built Foundation`)

Today, WebbiOS Core provides a standalone open-core runtime: fail-closed authentication, RBAC, Local Registry, Single API Entry Point Gateway, Inter-App Broker, isolated per-App D1 databases, and the Universal Dashboard host shell with optional single-bundle SRI micro-frontends.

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
        AppA["Stateful App Worker + Optional MFE<br/>(e.g., Catalog / CRM)<br/>[As-Built Foundation]"]:::foundation
        AppAD1[("App A D1 (Isolated)<br/>[As-Built Foundation]")]:::foundation
        AppB["Stateful App Worker + Optional MFE<br/>(e.g., Service Ops)<br/>[As-Built Foundation]"]:::foundation
        AppBD1[("App B D1 (Isolated)<br/>[As-Built Foundation]")]:::foundation
        AppA --- AppAD1
        AppB --- AppBD1
    end

    subgraph ControlPlane["Optional Out-of-Band Control Plane"]
        CP["Release Catalog & Signed Distribution<br/>(Never on live business request path)<br/>[As-Built Foundation]"]:::foundation
    end

    Themes -->|"Runtime HTTPS (Single API)"| Gateway
    AdminUI -->|"Runtime HTTPS + MFE"| Gateway
    ExtClients -->|"Runtime HTTPS / Scoped Tokens"| Gateway

    Gateway -->|"Runtime: Authenticated HTTPS<br/>+ Short-Lived ES256 Delegation JWT"| AppA
    Gateway -->|"Runtime: Authenticated HTTPS<br/>+ Short-Lived ES256 Delegation JWT"| AppB
    AppA <-->|"Runtime: Brokered Contracts<br/>(core.audit.v1 / Service APIs)"| Gateway
    AppB <-->|"Runtime: Brokered Contracts"| Gateway

    CP -.->|"Out-of-Band Signed Releases<br/>(100% Autonomous When Offline)"| Core
```

### 1.2. AI Workspace & Independent AI Services (`As-Built` Chat & Images / `Target` AI App Actions & MCP)

The workspace experience centers on **one workspace for everyday tasks** while keeping **Independent AI Services** optional and decoupled from Core. Business Apps remain the authoritative owners of canonical records, revisions, permissions, and publication rules — a chat transcript is never the authoritative business record. Essential administration, direct record editing, and existing App screens remain usable without AI inference.

```mermaid
flowchart TB
    classDef foundation fill:#e3f2fd,stroke:#1565c0,stroke-width:1.5px,color:#0d47a1
    classDef planned fill:#fff8e1,stroke:#ef6c00,stroke-width:1.5px,stroke-dasharray:5 5,color:#e65100

    subgraph Experience["Workspace & Client Layer"]
        direction LR
        Workspace["AI Workspace & Timeline<br/>Conversation · Pictures ·<br/>Specialist Editors · Direct Actions<br/>(Works Without AI Inference)<br/>[As-Built]"]:::foundation
        ExtAI["External AI / MCP Clients<br/>(Scoped Tools & Resources)<br/>[Target / Planned]"]:::planned
    end

    subgraph CoreLayer["WebbiOS Core — Minimal Standalone Kernel [As-Built Foundation]"]
        Gateway["Core API Gateway & Broker<br/>Fail-Closed Auth · RBAC · Local Registry · Audit<br/>(Zero Mandatory Core AI)"]:::foundation
    end

    subgraph OptionalAI["Independent AI Services"]
        AIServices["Independent AI Services<br/>5 Providers · Chat · Images · Spending Limits<br/>(Agent Runtime / MCP: Target / Planned)<br/>[As-Built + Planned]"]:::foundation
    end

    subgraph DomainApps["Business Apps (Authoritative Domain Owners)"]
        ContentApp["Business Apps (e.g., Content / CRM / Ops)<br/>Canonical Records · Revisions · Validation ·<br/>Explicit Human Approval · Isolated D1"]:::foundation
    end

    subgraph Delivery["Independent Frontends & Themes"]
        WebSite["Public Websites / Themes<br/>(Reads Published Revisions Only)"]:::foundation
    end

    Workspace -->|"Direct API &<br/>Scoped Actions"| Gateway
    ExtAI -.->|"Planned: MCP / Scoped API"| Gateway
    Gateway -->|"Runtime: Chat & Images"| AIServices
    AIServices -.->|"Planned: Authorized AI<br/>Actions Inside Apps"| Gateway
    Gateway -->|"Runtime: Authenticated HTTPS +<br/>ES256 Delegation JWT"| ContentApp
    WebSite -->|"Published-Only Public API"| Gateway
```

> **Diagram Legend:**
> - **Node Status:** `[As-Built]` (green) = implemented in Core/Clients; `[As-Built Foundation]` (blue) = foundation implemented in code, full live multi-app / MFE independence verification pending; `[Target / Planned]` (amber dashed) = planned architecture, not yet implemented.
> - **Edge Semantics:** Solid arrows (`-->`) = **runtime request path**; Dashed arrows (`-.->`) = **out-of-band distribution** (Control Plane -> Core) OR **planned future paths** (explicitly labeled `Planned:` on each edge).

---

## 2. Request Flow, Delegation & Inter-App Broker (`As-Built Foundation`)

Every client communicates through a **Single API Entry Point** (`@webbios/api`). Apps never trust raw client headers, never share signing secrets across trust boundaries, and never read another App's D1 database directly.

```mermaid
sequenceDiagram
    autonumber
    participant Client as Dashboard / Theme / Client
    participant Core as Core API Kernel (@webbios/api)
    participant AppA as App A Worker (Isolated D1)
    participant AppB as App B Worker (Isolated D1)

    Client->>Core: HTTPS Request (/v1/apps/app-a/...) + Session JWT
    Core->>Core: Verify Session, D1 RBAC & Local Registry Policy (Fail-Closed)
    Core->>AppA: Authenticated HTTPS + Short-Lived ES256 Delegation JWT (<= 60s)<br/>+ Single-Use Broker User Proof (when granted)
    AppA->>AppA: Verify Core JWKS + Local Authorization & Idempotency
    AppA->>Core: POST /v1/broker/apps/app-b/...<br/>(ES256 Broker Assertion <= 30s + User Proof + Idempotency-Key)
    Core->>Core: Verify Assertion, Atomic Replay Guard & Route Grant
    Core->>AppB: Forward Scoped ES256 Delegation JWT
    AppB-->>Core: Sanitized Contract Response
    Core-->>AppA: Broker Response
    AppA->>Core: POST /v1/broker/core/audit/events (core.audit.v1)
    AppA-->>Core: Domain Response
    Core-->>Client: Sanitized HTTPS Response
```

---

## 3. Target Extensibility Layer: AI-Native, Event-Driven, Cost-Aware & Global-Ready (`Target / Planned`)

To keep WebbiOS Core minimal, stable, and Free-first, future AI, workflow, and event-delivery capabilities are architected as **optional independent Apps** integrating through open, versioned contracts mediated at runtime by **Core Gateway & Broker** — never mandatory Core bloat and never direct App database access.

```mermaid
flowchart LR
    classDef foundation fill:#e3f2fd,stroke:#1565c0,stroke-width:1.5px,color:#0d47a1
    classDef planned fill:#fff8e1,stroke:#ef6c00,stroke-width:1.5px,stroke-dasharray:5 5,color:#e65100

    subgraph Contracts["Open Extension Contracts (Target / Planned)"]
        Cap["Manifest v2.x + OpenAPI / JSON Schema<br/>Commands · Queries · Events · Resource Disclosure"]:::planned
        Events["Hybrid Event Contract<br/>CloudEvents v1.0 · AsyncAPI 3.0<br/>App-Owned Transactional Outbox"]:::planned
        Fields["App-Owned Custom Fields<br/>JSON Schema Validated in App D1<br/>(No Global Core EAV)"]:::planned
        Global["Global-Ready Context<br/>BCP 47 · ISO 3166 · ISO 4217 · IANA TZ<br/>User > Instance > en"]:::planned
    end

    subgraph Mediator["Core Runtime Mediation & Disclosure"]
        CoreGW["Core Gateway · Inter-App Broker<br/>Local Registry · RBAC · Audit<br/>Pre-Install Resource/Cost Disclosure<br/>[As-Built Foundation + Planned Extensions]"]:::foundation
    end

    subgraph OptionalApps["Optional Independent Services & Apps (Target / Planned)"]
        AI["Independent AI Services (As-Built)<br/>5 Providers · Chat · Images · Limits<br/>(Agent Runtime: Target / Planned)"]:::foundation
        MCP["MCP Adapter / Server<br/>Projects Authorized Capabilities as Tools<br/>Mandatory HITL Approval for High-Risk Actions"]:::planned
        WF["Workflow & Event Delivery Apps<br/>Durable Workflows · Signed Outbound Webhooks"]:::planned
        Telemetry["Optional Resource & Cost Telemetry<br/>Monitoring · Forecasts · Alerts · Local Budgets"]:::planned
    end

    Contracts -.->|"Declared & Validated By"| CoreGW
    AI -.->|"Authorized Broker Calls Only"| CoreGW
    MCP -.->|"Fail-Closed RBAC + HITL + Audit"| CoreGW
    WF -.->|"Authorized Broker & Event Calls"| CoreGW
    Telemetry -.->|"Out-of-Band & Local Metrics"| CoreGW
```

---

## 4. Implementation Status Matrix (`As-Built` vs `Target / Planned`)

| Layer / Capability | Current Status | Notes |
| :--- | :---: | :--- |
| **Core API Kernel (`@webbios/api`) & Core D1 (`@webbios/db`)** | `As-Built Foundation` | Hono + Drizzle D1, fail-closed auth/RBAC, Local Registry, Key Lifecycle, Generic App Gateway (`/v1/apps/:slug/*`), Inter-App Broker (`/v1/broker/*`), both `https-custom-domain` and `workers-dev-account-bound` Free Domain transport profiles, and Dynamic App Navigation API. |
| **Universal Dashboard Host (`@webbios/dashboard`), SDK (`@webbios/sdk`), UI (`@webbios/ui`), CLI (`@webbios/cli`)** | `As-Built` | Vite + React MFE host with Unified App Store and RBAC-gated Dynamic App Navigation, shared UI components, TypeScript SDK & server middlewares, CLI packaging tools. Legacy modules (`ThemeBuilderPage`, SDK domain modules, Core `ai`/`chatbot` routes) remain pending scheduled extraction/cleanup. |
| **Self-Service Lifecycle, Dedicated Executor & ES256 Signed Distribution** | `As-Built Foundation` *(Private Pilot)* / `Deferred` *(Public)* | Customer-hosted per-instance Dedicated Executor, `v3` `ECDH-ES+A256GCM` asymmetric OAuth bootstrap, ES256 signed immutable Layer 2A/2B distribution, and Free/Custom Domain onboarding verified in controlled private pilot. **Public self-service onboarding activation remains deferred (`NOT WAIVED`).** |
| **Open Extension Ecosystem & 3-Channel Open Distribution** | `Target / Planned` | Independent external App/Theme development via public contracts/SDK/CLI, plus multi-source signed distribution (voluntary Official Marketplace, external/private registries, and direct signed package install) with explicit customer trust, key rotation/revocation, and zero unsigned bypasses. |
| **Infrastructure Independence (`Cloudflare First, Not Cloudflare Only`)** | `Target / Planned` | Cloudflare remains the preferred Free-first reference deployment. Long-term capability-based infrastructure contracts and provider adapters targeting portable Node.js self-hosting are planned and **not yet supported or verified**. |
| **3-Layer App Manifest & Isolated Per-App D1** | `As-Built Foundation` / `Target` | Normative specification in [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md); Manifest v2 gateway and broker validation implemented in Core; full multi-app MFE independence verification remains open. |
| **Hybrid Event Architecture (CloudEvents, AsyncAPI, Transactional Outbox, Signed Webhooks)** | `Target / Planned` | Current Core `webhooks` route is CRUD-only; event envelope, namespace authorization, outbox, and signed delivery are planned target extensions. |
| **Independent AI Services** | `As-Built` *(Chat, Images, 5 Providers, Limits)* / `Target` *(Agents, MCP, AI App Actions)* | Headless independent App (`ai-services`) providing 5 providers (Cloudflare Workers AI, Anthropic Claude, Google Gemini, OpenAI, OpenRouter), encrypted keys, chat, chat pictures, spending limits, and Broker text/image contracts. Autonomous agents, MCP adapters, and AI calling into Business Apps remain `Target / Planned`. |
| **AI Workspace & Timeline (`/` and `/workspace`)** | `As-Built` *(Chat, Images, Text Handoff, Activity Feed)* / `Target` *(Voice, AI App Actions)* | Implemented in `@webbios/dashboard` with direct editing without AI inference, model menu, chat pictures, SVG preview, text handoff into single-bundle SRI MFE panes, and Timeline activity feed. Voice input and AI-driven App mutations remain `Target / Planned`. |
| **App-Owned Custom Fields (JSON Schema)** | `Target / Planned` | Planned per-App JSON Schema-validated extension pattern preserving strict per-App D1 isolation (no global Core EAV engine). |
| **Cost-Aware Resource Disclosure & Usage Monitoring** | `Target / Planned` | Planned Core/App/Theme Manifest resource/cost disclosure contract, pre-install/pre-update transparency, customer consent, and honest separation between technical limits, included allowances, overages, estimates, and locally enforceable controls. |
| **Global-Ready Architecture (Locale, Currency, Time Zone, Calendars, Units, Regional Rules)** | `Target / Planned` | Planned international standards contracts (`BCP 47`, `ISO 3166`, `ISO 4217`, `ISO 8601`, `IANA TZ`, `ECMA-402 Intl`, `SI`/`UCUM`, `E.164`) with `User > Instance > en` precedence and regional rules isolated in Apps. |

---

## 5. Normative Core Technical Specifications

Detailed public specifications for WebbiOS Core live under `architecture/`:

| Specification | Scope |
| :--- | :--- |
| [`architecture/CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md) | Core vision, monorepo As-Built vs Target inventory, component boundaries |
| [`architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md) | 3-layer App Manifest (`v2.0.0`), Signed Release Descriptor, Dependency DAG, Inter-App Contracts |
| [`architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md) | Single API Entry Point Gateway, `AppTransport` (Authenticated HTTPS), MFE trust boundary |
| [`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md) | Fail-closed auth, ES256 delegation tokens (`<= 60s`), per-App D1 isolation & migrations |
| [`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md) | Signed releases, SemVer 2.0.0 Version Integrity, independent Core/App/Theme lifecycles |

For developer guides, tutorials, and SDK API reference, see [docs.webbios.dev](https://docs.webbios.dev/).

---

## 6. Licensing & Open-Source Boundary

- **WebbiOS Core** (`cbcgroupteam/WebbiOS`) is open-source software licensed under **AGPLv3** ([`LICENSE`](LICENSE)). AGPLv3 grants open-source rights (self-hosting, inspection, modification, and redistribution under AGPLv3 terms) without transferring copyright ownership.
- Core operates 100% standalone without mandatory proprietary services or private runtime dependencies.
- Customers retain full ownership and control of their business data. Independent Apps, Themes, and optional external services interact through open, documented HTTP/contract boundaries and are governed by their respective licenses (commercial proprietary licensing eligibility remains subject to applicable legal assessment of AGPLv3 obligations).
