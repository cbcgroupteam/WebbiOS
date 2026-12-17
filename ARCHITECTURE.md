# WebbiOS Architecture Overview

> **Document Status:** `DRAFT — PUBLIC ARCHITECTURE OVERVIEW` *(Aligned with WebbiOS Core public technical specifications under [`architecture/`](architecture/CORE_ARCHITECTURE.md). Clearly separates **As-Built** implemented capabilities from **Target / Planned** architecture. Does not claim production readiness for planned capabilities.)*

**WebbiOS** is a **Free-first, Cloudflare-native, Modular Business Growth Platform** with an open-source (**AGPLv3**) standalone Core kernel. It is designed around four foundational engineering principles:

- **Minimal Core & Zero Business Logic:** Core provides platform primitives only (identity, RBAC, local registry, generic API gateway, inter-app broker, file storage, dashboard host, SDK, UI kit). Vertical business domains live in independent Apps.
- **Standalone & Runtime-Autonomous:** Every WebbiOS instance runs independently on its own Cloudflare resources with full ownership of source code and data. Optional out-of-band release distribution services are never on the live business request path.
- **Open & Extensible by Design (Target):** Open, versioned contracts for business capabilities, hybrid events, app-owned custom fields, independent AI services, cost transparency, and global regional adaptability — without locking users into proprietary Core forks.
- **Free-First & Cost-Aware:** Engineered to start lean on Cloudflare Free and scale predictably to Workers Paid only when workload demands justify it.

---

## 1. High-Level System Architecture

The diagram below distinguishes implemented **As-Built** runtime components (solid lines) from **Target / Planned** optional extensions and out-of-band services (dashed lines).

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
        AppExt["Optional Independent Extensions<br/>AI Services · Workflows · Event Delivery · MCP<br/>(Planned)"]
        AppA --- AppAD1
        AppB --- AppBD1
    end

    subgraph ControlPlane["Optional Out-of-Band Control Plane"]
        CP["Release Catalog & Signed Artifact Distribution<br/>(Never on live business request path)"]
    end

    Themes -->|"HTTPS (Single API Entry Point)"| Gateway
    AdminUI -->|"HTTPS + Module Federation"| Gateway
    ExtClients -->|"HTTPS / Scoped Tokens"| Gateway

    Gateway -->|"Authenticated HTTPS<br/>+ Short-Lived ES256 Delegation JWT"| AppA
    Gateway -->|"Authenticated HTTPS<br/>+ Short-Lived ES256 Delegation JWT"| AppB
    Gateway -.->|"Planned: Capability Contracts<br/>& CloudEvents"| AppExt
    AppA <-->|"Brokered Contracts<br/>(core.audit.v1 / Service APIs)"| Gateway
    AppB <-->|"Brokered Contracts"| Gateway

    CP -.->|"Signed Releases (Out-of-Band)<br/>100% Autonomous When Offline"| Core
```

---

## 2. Request Flow, Delegation & Inter-App Broker (`As-Built` Foundation)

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

## 3. Target Extensibility Layer: AI-Native, Event-Driven, Cost-Aware & Global-Ready (`Planned`)

To keep WebbiOS Core minimal, stable, and Free-first, future AI, workflow, and event-delivery capabilities are architected as **optional independent Apps** integrating through open, versioned Core contracts — never mandatory Core bloat.

```mermaid
flowchart LR
    subgraph Contracts["Open Extension Contracts (Target)"]
        Cap["Manifest v2.x + OpenAPI / JSON Schema<br/>Commands · Queries · Events · Resource Disclosure"]
        Events["Hybrid Event Contract<br/>CloudEvents v1.0 · AsyncAPI 3.0<br/>App-Owned Transactional Outbox"]
        Fields["App-Owned Custom Fields<br/>JSON Schema Validated in App D1<br/>(No Global Core EAV)"]
        Global["Global-Ready Context<br/>BCP 47 · ISO 3166 · ISO 4217 · IANA TZ<br/>User > Instance > en"]
    end

    subgraph OptionalApps["Optional Independent Services & Apps (Target)"]
        AI["Independent AI Services<br/>Model Gateway · Agent Runtime · Knowledge/RAG<br/>(Optional; Zero Mandatory Core AI)"]
        MCP["MCP Adapter / Gateway<br/>Projects Authorized Capabilities as MCP Tools<br/>Mandatory HITL Approval for High-Risk Actions"]
        WF["Workflow & Delivery Apps<br/>Durable Workflows · Signed Outbound Webhooks"]
        Cost["Resource & Cost Transparency<br/>Pre-Install Disclosure · Budgets · Alerts"]
    end

    Cap --> AI
    Cap --> MCP
    Cap --> WF
    Cap --> Cost
    Events --> WF
    Fields --> Cap
    Global --> AI
    Global --> WF
    AI -->|"Authorized Core Broker Calls Only"| Contracts
    MCP -->|"Fail-Closed RBAC + Audit"| Contracts
```

---

## 4. Implementation Status Matrix (`As-Built` vs `Target / Planned`)

| Layer / Capability | Current Status | Notes |
| :--- | :---: | :--- |
| **Core API Kernel (`@webbios/api`) & Core D1 (`@webbios/db`)** | `As-Built` | Hono + Drizzle D1, fail-closed auth/RBAC, Local Registry, Key Lifecycle, Generic App Gateway (`/v1/apps/:slug/*`), Inter-App Broker (`/v1/broker/*`). |
| **Universal Dashboard Host (`@webbios/dashboard`), SDK (`@webbios/sdk`), UI (`@webbios/ui`), CLI (`@webbios/cli`)** | `As-Built` | Vite + React MFE host, shared UI components, TypeScript SDK & server middlewares, CLI packaging tools. Legacy modules (`ThemeBuilderPage`, SDK domain modules, Core `ai`/`chatbot` routes) remain pending scheduled extraction/cleanup. |
| **3-Layer App Manifest & Isolated Per-App D1** | `As-Built` (Foundation) / `Target` (Full Ecosystem) | Normative specification in [`APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md); Manifest v2 gateway and broker validation implemented in Core. |
| **Hybrid Event Architecture (CloudEvents, AsyncAPI, Transactional Outbox, Signed Webhooks)** | `Planned (Target)` | Current Core `webhooks` route is CRUD-only; event envelope, outbox, and signed delivery are planned target extensions. |
| **Independent AI Services & MCP Integration** | `Planned (Target)` | Current Core still holds legacy `ai` and `chatbot` routes; target direction moves AI services into independent Apps using open, versioned capability contracts with least-privilege RBAC and human-in-the-loop approval for consequential actions. |
| **App-Owned Custom Fields (JSON Schema)** | `Planned (Target)` | Planned per-App JSON Schema-validated extension pattern preserving strict per-App D1 isolation (no global Core EAV engine). |
| **Cost-Aware Resource Disclosure & Usage Monitoring** | `Planned (Target)` | Planned Manifest resource/cost disclosure contract, pre-install/pre-update transparency, and honest separation between provider metrics, estimates, and enforceable controls. |
| **Global-Ready Architecture (Locale, Currency, Time Zone, Units, Regional Compliance)** | `Planned (Target)` | Planned international standards contracts (`BCP 47`, `ISO 3166`, `ISO 4217`, `ISO 8601`, `IANA TZ`, `ECMA-402 Intl`, `SI`/`UCUM`, `E.164`) with `User > Instance > en` precedence and regional rules isolated in Apps. |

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

- **WebbiOS Core** (`cbcgroupteam/WebbiOS`) is open-source software licensed under **AGPLv3** ([`LICENSE`](LICENSE)).
- Core operates 100% standalone without mandatory proprietary services or private runtime dependencies.
- Independent Apps, Themes, and optional external services interact through open, documented HTTP/contract boundaries and may carry separate licenses subject to applicable legal terms.
