# WebbiOS App Runtime, Gateway & Transport Specification

> **STATUS: `v1.1.0-draft — DRAFT — NOT EFFECTIVE` (Draft `06/12/2026`)**
> Draft technical specification revision — **not yet effective** pending review and maintainer approval. The officially effective **`v1.0.0 — OFFICIAL — EFFECTIVE`** baseline remains intact on `main` at commit `f6e87a5ff318e98adc673ee534510a2f3bb41325` (`05/12/2026`).
> The default candidate transport (**Authenticated HTTPS to per-App Worker Custom Domains**) remains **`TARGET / PENDING POC`** and has not yet been runtime-verified on Cloudflare Free and Paid profiles.

---

## 1. As-Built vs Target Runtime Summary

| Capability | As-Built (`@webbios/api` & `@webbios/dashboard`) | Target Architecture (`v1.0.0`) |
| :--- | :--- | :--- |
| **Backend Routing** | App-specific gateway routes hardcoded in `apps/api/src/index.ts` forwarding via static `[[services]]` bindings in `wrangler.toml`. | Generic registry-driven Gateway (`/v1/apps/:slug/*`) using an `AppTransport` interface — **zero Core source changes and zero Core redeploy per App**. |
| **App Installer** | Writes `active` state early in installation flow; embeds app-specific menu/migration branches. | 3-phase **Planner → Approval → Executor/Reconciler** with immutable plans, per-instance lock, operation journal, and readiness gate before activation. |
| **Frontend Loading** | `RemoteAppLoader.tsx` dynamically loads Module Federation remote from stored `workerUrl`. | Registry-driven, version-pinned, first-party signed remote entry with explicit shared dependency compatibility and Error Boundary isolation. |
| **Control Plane Coupling** | Dashboard and API routes call hardcoded central platform URLs. | Runtime reads **100% from Local Registry**; Control Plane offline never disrupts installed business operations. |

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
- **Uniform Route Pattern:** Core exposes a registry-driven gateway (illustrative pattern: `/v1/apps/:slug/*` for authenticated admin/user APIs and an explicitly separated public allowlist `/v1/public/apps/:slug/*` for declared public endpoints).
- **Mandatory Gateway Pipeline:**
  1. Resolve `slug` in Local Installation Registry; reject (`404`/`503`) if not installed or not `active`.
  2. Verify requested method and path against the App's declared **`backend.routes` (`public` vs `admin`) allowlist** (no blind wildcard forwarding of internal/admin paths).
  3. Enforce fail-closed authentication and mint a short-lived canonical delegation token (`iss`, `aud`, `inst`, `sub`, `caller_service`, `auth_ctx`, `scope`, `iat`, `exp`, `jti`) — never forwarding raw Core signing secrets or trusting client-spoofed identity headers.
  4. **Service-to-Service Auth on Public APIs:** Even for unauthenticated public routes (`/v1/public/apps/:slug/*`), Core Gateway **must still mint a signed service token** with `auth_ctx: "anonymous_public"`, `sub: null`, `caller_service: "core-gateway"`, and minimal explicit public scopes (e.g., `["<slug>.public.read"]`). App Workers verify this service token fail-closed (preventing direct internet bypass) and **never fabricate a user identity**.
  5. Attach `X-Correlation-Id`, forward via `AppTransport`, and record structured PII-redacted audit telemetry.

---

## 5. `AppTransport` Interface & Transport Profiles

To decouple Core from any single Cloudflare routing mechanism, Core delegates all App invocations through an `AppTransport` abstraction:

```ts
export interface AppTransportTarget {
  appSlug: string;
  instanceId: string;
  releaseVersion: string;
  transportType: 'https-custom-domain' | 'service-binding' | 'wfp-dispatch';
  endpoint: string; // Provisioned exact hostname or binding identifier from Local Registry
}

export interface AppTransport {
  invoke(target: AppTransportTarget, request: Request, timeoutMs: number): Promise<Response>;
}
```

### 5.1. Transport Comparison (`TARGET / PENDING POC` — Public Cloudflare Docs Retrieved `2026-12-04`)

> *Note:* Platform quotas (hard limits), base included usage, and overage billing are distinct; published base tier prices do not represent total account invoices. Actual billing and Free-tier CPU headroom remain unverified pending isolated PoC execution.

| Transport Option | Meets Zero Core Redeploy? | Infrastructure Profile | Status | Notes & Mandatory Controls |
| :--- | :---: | :--- | :---: | :--- |
| **A. Registry-Driven Authenticated HTTPS to Worker Custom Domains** | **YES** | **Free-First (`$0` base) & Standard (`$5/mo` Workers Paid base + usage overages)** | **Default Candidate (`Pending PoC`)** | Cloudflare docs (`2026-12-04`) confirm same-zone `fetch()` to Worker Custom Domains works without static Service Bindings (unlike Routes), with a `100` Custom Domains/zone quota. Requires strict host allowlist, `redirect: 'manual'`, disabled `*.workers.dev`/preview URLs, target fail-closed auth, replay protection, and **no reliance on same-zone WAF**. |
| **B. Static Service Bindings** | **NO** *(requires Core `wrangler` update & redeploy)* | Free / Standard | **Rejected as App default** | Allowed only for stable, fixed internal Core services where zero-hop binding is explicitly justified. |
| **C. Workers for Platforms (WfP) Dynamic Dispatch** | **YES** | **Scale (Optional — `$25/mo` WfP component + other resource/overage charges)** | **Optional Future Profile** | Useful if untrusted third-party code isolation or >100 dynamic Apps per zone becomes a hard requirement; **not** required for Foundation. |

### 5.2. Hard Security Invariants for HTTPS Custom Domains
1. **Exact Provisioned Host Allowlist:** Target hostname comes strictly from the Local Installation Registry (provisioned by approved installer); never constructed from untrusted request input or raw manifest URLs.
2. **No Redirect Following:** Gateway invokes `fetch(url, { redirect: 'manual' })` to prevent open-redirect SSRF.
3. **Disable Alternate Entrypoints:** App Workers set `workers_dev = false` and disable preview URLs so traffic cannot bypass documented custom-domain policies.
4. **Target-Side Fail-Closed Verification:** Every App Worker independently verifies the short-lived canonical delegation token (`iss`, `aud`, `inst`, `sub`, `caller_service`, `auth_ctx`, `scope`, `exp`, `jti`) — including `anonymous_public` calls on public routes — because same-zone calls do not evaluate target WAF rules.
5. **Bounded Latency & Replay Controls:** Enforce strict per-call timeouts, bounded retries for safe reads only, and `Idempotency-Key` / `jti` replay protection for mutations.

---

## 6. Inter-App Communication Broker

When App A calls an exported contract of App B:
1. App A calls the Core Broker endpoint with its scoped service credential and (if acting for a user) the delegated user context.
2. Core verifies that App A holds an approved `required` or `optional` dependency on App B's `contractId`, confirms both Apps are `active` in the same instance, and mints a fresh short-lived canonical token setting `caller_service: "<app-a-slug>"`, `auth_ctx: "user_delegated"` (with `sub: "<userId>"`) or `auth_ctx: "service_only"` (with `sub: null`), and minimal target `scope`.
3. Core forwards the request to App B via `AppTransport`.
4. App B verifies token signature, `aud`, `inst`, `caller_service`, `auth_ctx`, `scope`, and domain/record-level policy before responding.
