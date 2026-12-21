# WebbiOS App Runtime, Gateway & Transport Specification

> **STATUS: `v1.1.1 — OFFICIAL — EFFECTIVE UPON COMPLETED MAINTAINER INTEGRATION & VERIFICATION`** *(Supersedes `v1.1.0 — OFFICIAL — EFFECTIVE` upon completed maintainer integration & verification; reconciles Section 1 As-Built summary with implemented Generic App Gateway, `https-custom-domain` + `workers-dev-account-bound` Free Domain transport, and Unified App Store / Dynamic App Navigation; adds `Cloudflare First, Not Cloudflare Only` provider-adapter target note. Does not claim production SLA compliance or Node.js runtime support.)*

---

## 1. As-Built vs Target Runtime Summary

| Capability | As-Built Foundation (`@webbios/api` & `@webbios/dashboard`) | Target Architecture (`v1.1.1` + Open Ecosystem & Portability) |
| :--- | :--- | :--- |
| **Backend Routing** | Registry-driven Generic App Gateway (`/v1/apps/:slug/*`, `/v1/public/apps/:slug/*`, `/v1/broker/*`) supporting both `https-custom-domain` and `workers-dev-account-bound` Free Domain transport with zero static `[[services]]` App bindings. | Full `AppTransport` abstraction preserving Cloudflare as the preferred reference deployment while enabling future portable Node.js provider adapters (`Cloudflare First, Not Cloudflare Only` — `Target / Planned`, not yet supported). |
| **App Installer** | 3-phase Planner → Approval → Customer-Hosted Dedicated Executor with immutable ES256 signed plans, operation journal, and readiness verification (verified in private pilot; public self-service onboarding activation deferred). | Multi-source signed extension lifecycle (voluntary Official Marketplace, independent external registries, direct signed packages) with explicit publisher trust, key rotation/revocation, and zero unsigned bypasses. |
| **Frontend Loading** | `RemoteAppLoader.tsx` with Unified App Store and RBAC-gated Dynamic App Navigation (`menus.ts` + `navigation-builder.ts`). | Full multi-App MFE independence verification with complete Asset Integrity Manifest (`SHA-256`/SRI for `remoteEntry.js` and all JS/CSS chunks) and Error Boundary isolation. |
| **Control Plane Coupling** | Runtime reads from Local Registry (`wb_local_installations`); offline Control Plane does not disrupt installed instance business traffic. | 100% standalone runtime autonomy across both Cloudflare and future portable Node.js deployments. |

---

## 2. Installer & Reconciler Architecture (Planner / Executor / Reconciler)

1. **Strict Lifecycle Separation:**
   `build` ≠ `package` ≠ `publish` ≠ `install` ≠ `activate`. Publishing a release never implicitly installs or deploys it to any runtime instance.
2. **Planning Phase (Read-Only):**
   - Validates Signed Release Descriptor, signature, `SHA-256` digests, Core/SDK/UI compatibility, and dependency DAG.
   - Computes exact resource diff (logical-to-physical mapping), migration diff, route exposure diff, and **privilege diff**.
   - Produces an **Immutable Plan** bound to the current instance state checksum (drift check).
3. **Approval Gate:**
   - Operator/Owner explicitly approves the immutable plan (and privilege diff) before execution begins.
4. **Execution & Reconciliation Phase:**
   - Acquires a **per-instance operation lock** to prevent concurrent state mutations.
   - Re-verifies no state drift occurred since planning.
   - Writes every step to the **Operation Journal** (idempotent step IDs).
   - Executes target deployment via an **Operator-Approved Deployment Adapter**, runs App-owned migrations, updates Local Registry to `verifying`, and probes the App's readiness contract.
   - Transitions the atomic `active` release pointer **only after readiness passes**.
   - On partial failure, marks `failed` or `recovery_required` and runs controlled compensating actions while preserving existing active release and user data.

---

## 3. Dynamic Frontend Loader (`@webbios/dashboard`)

- **Trust Boundary Warning:** Vite Module Federation executes remote JavaScript **inside the same browser origin and DOM trust boundary as the Dashboard Host** — it is **NOT a security sandbox**. Likewise, Content Security Policy (CSP) is a defense-in-depth mitigation, **not** a JavaScript isolation sandbox.
- **Full Bundle & Chunk Integrity Chain:** A single `remoteEntry.js` digest alone is **insufficient** because Module Federation dynamically imports secondary JS and CSS chunks at runtime.
- **Target Controls:**
  1. **Complete Asset Integrity Manifest:** Layer 2A Signed Release Descriptor pins `SHA-256` / SRI hashes for `remoteEntry.js` **and every emitted frontend JS/CSS chunk** served from immutable, versioned URLs. Integrity is verified at publish/install time and enforced before execution.
  2. **First-Party Signed Only (Foundation/Pilot):** Only verified first-party Apps with pinned immutable asset manifests in the Local Registry may be loaded.
  3. **No Arbitrary Remote URLs:** The host rejects any runtime URL not registered by an approved installation record.
  4. **Shared Dependency Compatibility:** Host and remote declare compatible versions for `react`, `react-dom`, `react-router-dom`, `@webbios/sdk`, `@webbios/ui`, and `i18next`.
  5. **Error Boundary & Route Guarding:** Every remote mount is wrapped in a host Error Boundary so a failing App UI cannot crash the Dashboard shell. Disabled/uninstalled App routes are unmounted and blocked at the host and gateway.

---

## 4. Generic Backend API Gateway (`Single API Entry Point`)

- **Single API Entry Point per Instance:** Each WebbiOS instance exposes **one official API hostname** (e.g., `api.example.com`) served by the Core API Gateway for both Core and installed Apps. Themes, Dashboard, and external/mobile clients call only this official hostname; per-App Worker technical hostnames are internal gateway targets and **never** client-facing API endpoints.
- **Canonical External API URL Convention (`Core >=1.0.0-rc.12`):**
  - **Core Public API:** `/{api-version}/public/{resource}` (e.g., `/v1/public/instance-metadata`, `/v1/public/jwks`)
  - **Core Admin API:** `/{api-version}/admin/{resource}` (e.g., `/v1/admin/apps`, `/v1/admin/menus`)
  - **App Public API:** `/{api-version}/public/apps/{app-slug}/{resource}` (e.g., `/v1/public/apps/repair-service/lookup`, `/v1/public/apps/repair-service/requests`, `/v1/public/apps/repair-service/_mfe/remoteEntry.js`)
  - **App Admin API:** `/{api-version}/admin/apps/{app-slug}/{resource}` (e.g., `/v1/admin/apps/catalog/groups`, `/v1/admin/apps/repair-service/tickets`)
  - **Design Principles:** Zero duplicated API version or access scope in external URLs; stable lowercase hyphen-separated App slugs; API contract versioning independent of Core/App release versions; external contracts decoupled from internal runtime paths; Core Admin Lifecycle endpoints (`/v1/admin/apps`, `/plans/*`, `/operations/*`, `/:slug/runtime`, `/:slug/enable`, `/:slug/disable`, `/:slug/resources`, `/:slug/client-keys`) always take strict precedence over App Admin Gateway routes.
- **Explicit External-to-Internal Gateway Mapping & Legacy Compatibility:**
  - Core Gateway explicitly maps canonical external paths (`/{api-version}/public/apps/{slug}/{resource}` → internal `/{api-version}/public/{resource}` or direct exact manifest match; `/{api-version}/admin/apps/{slug}/{resource}` → internal `/{api-version}/{resource}` or direct exact manifest match). If both direct and version-mapped manifest routes match, Gateway fails closed (`503 AMBIGUOUS_ROUTE_POLICY`).
  - **Legacy Aliases (Deprecated):** `/v1/public/apps/{slug}/v1/public/{resource}` and `/v1/apps/{slug}/*` remain temporarily supported for backward compatibility, resolving to the **exact same** verified manifest route, authorization scopes, payload limits, audit identity, and upstream rate-limit bucket (preventing alias-based security or quota bypass), and emit `Deprecation: true`. New consumers MUST use the canonical convention only; legacy aliases will be removed in a future major contract version after consumer migration.
- **Mandatory Gateway Pipeline:**
  1. Resolve `slug` in Local Installation Registry; reject (`404`/`503`) if not installed or not `active`.
  2. Verify requested method and path against the App's declared **`backend.routes` (`public` vs `admin`) allowlist** (no blind wildcard forwarding of internal/admin paths).
  3. Enforce fail-closed authentication and mint a short-lived canonical delegation token (`iss`, `aud`, `inst`, `sub`, `caller_service`, `auth_ctx`, `scope`, `iat`, `exp`, `jti`) — never forwarding raw Core signing secrets or trusting client-spoofed identity headers.
  4. **Service-to-Service Auth on Public APIs:** Even for unauthenticated public routes (`/v1/public/apps/:slug/*`), Core Gateway **must still mint a signed service token** with `auth_ctx: "anonymous_public"`, `sub: null`, `caller_service: "core-gateway"`, and minimal explicit public scopes (e.g., `["<slug>.public.read"]`). App Workers verify this service token fail-closed (preventing direct internet bypass) and **never fabricate a user identity**.
  5. **Trusted Client Rate-Limit Identity on Public POST (`Core >=1.0.0-rc.12`):** For rate-limited Public `POST` requests, Core Gateway derives a privacy-safe, instance-scoped SHA-256 client token (`X-WebbiOS-Client-Id`, 32 hex chars, zero raw IP PII) exclusively from the authoritative ingress IP header (`CF-Connecting-IP`), rejects any inbound client-supplied `X-WebbiOS-Client-Id` fail-closed (`400 UNTRUSTED_HEADER_REJECTED`), and fails closed (`503 CLIENT_IDENTITY_UNAVAILABLE`) if trusted ingress client identity is unavailable. Both canonical endpoints and legacy aliases propagate the identical `X-WebbiOS-Client-Id` so downstream App rate limiters share one atomic per-client bucket without trusting spoofable `X-Forwarded-For` or `User-Agent` headers.
  6. Attach `X-Correlation-Id`, forward via `AppTransport`, and record structured PII-redacted audit telemetry.

---

## 5. `AppTransport` Interface & Transport Profiles

To decouple Core from any single Cloudflare routing mechanism, Core delegates all App invocations through an `AppTransport` abstraction:

```ts
export interface AppTransportTarget {
  appSlug: string;
  instanceId: string;
  releaseVersion: string;
  transportType: 'https-custom-domain' | 'workers-dev-account-bound' | 'service-binding' | 'wfp-dispatch';
  endpoint: string; // Provisioned exact hostname or binding identifier from Local Registry
}

export interface AppTransport {
  invoke(target: AppTransportTarget, request: Request, timeoutMs: number): Promise<Response>;
}
```

### 5.1. Transport Comparison (`ADR-TRANSPORT-001 v1.1.0 — OFFICIAL — EFFECTIVE` upon Merge/Ratification)

> *Note:* Platform quotas (hard limits), base included usage, and overage billing are distinct; published base tier prices do not represent total account invoices. Isolated Free-tier PoC findings are summarized in Section 5.3; **Workers Paid (`$5/mo`) runtime, live multi-App production Free-Domain latency, per-scenario Edge wall-time targets, and production SLAs remain `NOT VERIFIED` until live release gate validation**.

| Transport Option | Meets Zero Core Redeploy? | Infrastructure Profile | Status | Notes & Mandatory Controls |
| :--- | :---: | :--- | :---: | :--- |
| **A. Registry-Driven Authenticated HTTPS to Worker Custom Domains (`https-custom-domain`)** | **YES** | **Free-First (`$0` base) & Standard (`$5/mo` Workers Paid base + usage overages)** | **Foundation Custom-Domain Default (`ADR-TRANSPORT-001 v1.1.0`)** | Cloudflare docs (`2026-12-04`) confirm same-zone `fetch()` to Worker Custom Domains works without static Service Bindings (unlike Routes), with a `100` Custom Domains/zone quota. Requires strict host allowlist, `redirect: 'manual'`, disabled `*.workers.dev`/preview URLs, target fail-closed auth, replay protection, **`OBS-01..04` hardening**, and **no reliance on same-zone WAF**. |
| **B. Account-Scoped Workers.dev Transport (`workers-dev-account-bound`)** | **YES** | **Free-First (`$0` base, zero zone/domain required)** | **Foundation Free-Domain Default (`ADR-TRANSPORT-001 v1.1.0`)** | Enables full App Install, Update, Gateway routing, MFE loading, and Core Broker audit/calls in Free Domain Mode (`*.workers.dev`). App Workers enable account-bound subdomain routing (`workers_dev = true`, `previews_enabled = false`) and restrict accepted Core API/JWKS/target origins strictly to `<single-label>.<allowedAccountWorkersDevSubdomain>`. Rejects bare `<slug>.workers.dev`, nested multi-label subdomains, `*.pages.dev`, and foreign-account `.workers.dev` hostnames fail-closed. |
| **C. Static Service Bindings** | **NO** *(requires Core `wrangler` update & redeploy)* | Free / Standard | **Rejected as App default** | Allowed only for stable, fixed internal Core services where zero-hop binding is explicitly justified. |
| **D. Workers for Platforms (WfP) Dynamic Dispatch** | **YES** | **Scale (Optional — `$25/mo` WfP component + other resource/overage charges)** | **Optional Future Profile (Not Used in Foundation)** | Useful only if untrusted third-party code isolation or >100 dynamic Apps per zone becomes a hard requirement; **not** used in Foundation. |

### 5.2. Hard Security Invariants for HTTPS Custom Domains & Account-Scoped Free Domains
1. **Exact Provisioned Host Allowlist & Mode Compatibility:** Target hostname comes strictly from the Local Installation Registry (provisioned from signed manifests by an approved Executor) and must declare compatibility with the instance's active transport capability (`https-custom-domain` or `workers-dev-account-bound`). Never construct target URLs from untrusted request input or raw unverified manifest fields.
2. **Strict Account-Subdomain Scoping (`workers-dev-account-bound`):** When an instance operates without a custom domain (`free_domain`), BOTH Core (via `APP_PROVISIONING_POLICY_JSON` / Registry host validator) and App Workers (via `ALLOWED_WORKERS_DEV_SUBDOMAIN`) MUST validate that peer Core/App/JWKS HTTPS origins have an exact host suffix `<single-label>.<accountSubdomain>.workers.dev` matching the verified Cloudflare account subdomain — rejecting `*.pages.dev`, bare `*.workers.dev`, multi-label prefixes, and foreign account subdomains fail-closed. Custom-domain instances MUST continue disabling `workers.dev` (`workers_dev = false`, `previews_enabled = false`) on App Workers.
3. **Disable Preview URLs Always:** App Workers in both modes MUST set `previews_enabled = false` so unauthenticated or unversioned Worker preview endpoints cannot bypass gateway delegation checks.
4. **No Redirect Following:** Gateway invokes `fetch(url, { redirect: 'manual' })` to prevent open-redirect SSRF.
5. **Target-Side Fail-Closed Verification:** Every App Worker independently verifies the short-lived canonical delegation token (`iss`, `aud`, `inst`, `sub`, `caller_service`, `auth_ctx`, `scope`, `exp`, `jti`) — including `anonymous_public` calls on public routes — because neither same-zone Custom Domains nor `workers.dev` endpoints evaluate external gateway WAF policies.
6. **Dynamic App Extensibility (`APP_PROVISIONING_POLICY_JSON` v2.0.0):** Core provisioning policy policies use `mode: "dynamic_instance_namespace"` (and compatible Executor-managed ledger bindings) so newly published, signed, compatible Apps become installable dynamically with zero per-App Core or Executor source changes.
7. **Bounded Latency & Replay Controls:** Enforce strict per-call timeouts, bounded retries for safe reads only, and `Idempotency-Key` / `jti` replay protection for mutations.

### 5.3. Isolated Free-Tier PoC Verification Status & Known Limitations (`ADR-TRANSPORT-001 v1.0.0 — OFFICIAL — EFFECTIVE` upon Merge/Ratification)

> **Honesty & Scope Notice:** The summary below reflects isolated Free-tier (`$0` base, no WfP) technical PoC verification against a synthetic 3-Worker / 2-D1 sandbox. It **does not** represent production SLA compliance, **does not** alter `As-Built` Core runtime code, takes effect as an architecture addendum only upon merge/ratification into `main`, and **does not** automatically lift downstream implementation holds or close readiness gates prior to final acceptance.

| Area | Target / Criterion | PoC Status & Explicit Limitations |
| :--- | :--- | :--- |
| **Zero Core Redeploy** | `100%` immutable Core Deployment & Version ID across App lifecycle | **Verified on sandbox** (App upgrades, lifecycle toggles, dynamic registry host table); **live HTTPS to a 3rd physical App hostname remains `NOT VERIFIED`**. |
| **Negative Security, SSRF & Replay Controls** | `100%` fail-closed denial, `redirect: 'manual'`, `*.workers.dev` disabled, atomic idempotency/replay protection | **Verified on sandbox (`100%` negative tests pass)**, including separate asymmetric client assertions for inter-app broker calls and concurrent idempotency contention. |
| **Per-Worker CPU (`Free 10ms` Limit)** | `p95 ≤ 7 ms` per Worker & `0` CPU limit errors (`Error 1102`) | **Verified on sandbox sample** (`p95 ≤ 7 ms` per Worker, `0` errors); must be re-measured under real application workloads (no production SLA extrapolation). |
| **Client E2E Latency (`p95`)** | 1-hop `≤ 250 ms` / 2-hop `≤ 450 ms` | **`FAIL` (Recorded Exception — Targets NOT Lowered):** Client E2E `p95` exceeded `250 ms / 450 ms` during PoC and is explicitly retained as `FAIL` under an approved exception. No ISP root-cause attribution or production SLA is assumed. |
| **Per-Scenario Edge Wall-Time & Pure Transport Overhead** | Proposed: Edge wall-time `≤ 250 ms` (1-hop) / `≤ 450 ms` (2-hop); pure transport overhead `≤ 100 ms` | **`PROPOSED / NOT VERIFIED`:** Aggregate Edge wall-time alone does not prove individual scenario compliance; scenario-separated telemetry is mandatory before production. |
| **Workers Paid (`$5/mo`) Runtime** | Standard profile runtime behavior & cost verification | **`NOT VERIFIED`** (Cloudflare public documentation comparison only). |

### 5.4. Mandatory Pre-Implementation Hardening (`OBS-01..04`) & Pre-Production Gate (`ADR-TRANSPORT-001 v1.0.0 — OFFICIAL — EFFECTIVE` upon Merge/Ratification)

Before Foundation runtime implementation and before any production rollout, the following controls are mandatory:

1. **`OBS-01` — Trusted Provisioned Host Verification:** The Local Registry `provisioned_hosts` table must only accept host-to-worker mappings verified from **Signed Release Descriptors and an Operator-Approved Deployment Adapter** (binding `slug`, `instance_id`, `origin_host`, and `worker_script_id`), never raw request input or unapproved manifest fields.
2. **`OBS-02` — Monotonic `revocation_epoch`:** Enforce strictly increasing `revocation_epoch` (`next_epoch > current_epoch`) at both application and SQL/D1 layers (guarded updates and database constraints/triggers) so revoked tokens can never be re-enabled by epoch rollback.
3. **`OBS-03` — Key Lifecycle/Rotation & Broker Assertion Replay Protection:** Implement controlled `kid` key rotation (with bounded overlap and emergency revocation) for both Core signing keys and per-App client keys, plus `jti` replay protection (`TTL ≤ 30s`) on inter-app `broker_client_assertion` tokens (mandatory for all broker mutations).
4. **`OBS-04` — Fail-Closed Real Auth/RBAC:** Remove all test-subject stubs and integrate fail-closed Core Identity/Session/API-key authentication and deny-by-default Core RBAC verifying active user state and real scopes before minting `gateway_delegation` tokens; never trust client-supplied `sub` claims or headers.
5. **Pre-Production Verification Gate:**
   - Measure **scenario-separated latency** (1-hop read, 2-hop broker, write; cold vs warm; sequential vs concurrent; separate Edge wall-time vs Client E2E; `p50/p95/p99` pure transport overhead) and evaluate D1 query optimization or bounded caching with multi-isolate invalidation security proof.
   - Verify **quota amplification, D1 daily limit enforcement, and actual billing/cost** (distinguishing invocations vs billed requests and settled D1 analytics).
   - Complete an **independent security audit** covering `OBS-01..04` and live HTTPS verification of onboarding a **3rd physical App** with zero Core redeploy.

---

## 6. Inter-App Communication Broker

When App A calls an exported contract of App B:
1. App A calls the Core Broker endpoint with its scoped service credential and (if acting for a user) the delegated user context.
2. Core verifies that App A holds an approved `required` or `optional` dependency on App B's `contractId`, confirms both Apps are `active` in the same instance, and mints a fresh short-lived canonical token setting `caller_service: "<app-a-slug>"`, `auth_ctx: "user_delegated"` (with `sub: "<userId>"`) or `auth_ctx: "service_only"` (with `sub: null`), and minimal target `scope`.
3. Core forwards the request to App B via `AppTransport`.
4. App B verifies token signature, `aud`, `inst`, `caller_service`, `auth_ctx`, `scope`, and domain/record-level policy before responding.
