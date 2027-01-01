# WebbiOS App Manifest, Dependency & Service Contract Specification

> **STATUS: `v2.0.0 — OFFICIAL — EFFECTIVE` (Effective `07/12/2026`, superseding `v1.0.0` for Generic App Gateway v2 & Core Broker)**
> **HISTORICAL BASELINE & SUPERSEDED CLAUSES:** `Sections 1–6` below preserve the original `v1.0.0 — OFFICIAL — EFFECTIVE` specification (`05/12/2026`, historically retrievable at `main` commits `f6e87a5ff318e98adc673ee534510a2f3bb41325` and `c729d38e46c1383edaf7e5f6ad8ecc6dba0a8e7c`), including the unchanged **`OFFICIAL — EFFECTIVE`** Layer 2A Signed Release Descriptor (`schemaVersion: "1.0.0"`). `Section 7` (`v2.0.0 — OFFICIAL — EFFECTIVE`) supersedes `v1.0.0`'s source manifest route schema for Generic App Gateway v2 and establishes the normative **Source Manifest Schema `v2.0.0`**, **Broker User Proof (`wb-broker-user-proof+jwt`)**, and **App-Declared Audit Events (`POST /v1/broker/core/audit/events`)** contracts. Always distinguish **As-Built** local Core/SDK/Platform code from **Target / Deferred** runtime capabilities (live DEV verification, MFE runtime federation, stable channel promotion/downgrade, and `/v1/broker/core/me` remain deferred/not verified).

---

## 1. Purpose & Current Gap (`As-Built` vs `Target`)

- **As-Built:** Existing packaging scripts emit a minimal 4-field metadata object (`appName`, `version`, `buildTime`, `buildType`) with no dependency graph, no declared permissions/routes/resources, no migration digests, and no cryptographic integrity envelope.
- **Target:** A strict **3-layer Manifest Architecture** separating developer intent, immutable signed releases, and per-instance runtime bindings, combined with deterministic dependency resolution and versioned inter-app service contracts.

---

## 2. Three-Layer Manifest Architecture (With Separated Channel Promotion)

| Layer | Artifact | Owner / Producer | Mutability | Security Rule |
| :--- | :--- | :--- | :---: | :--- |
| **Layer 1** | `app.manifest.json` (Source Manifest) | App Developer | Versioned in source repo | Declarative intent only across 12 standardized groups. **Never** contains physical resource IDs, account IDs, secrets, arbitrary shell hooks, or untrusted privileged URLs. |
| **Layer 2A** | Immutable Release Descriptor (`release.json`) | Release Publisher / Control Plane | **Immutable** per `(artifactType, slug, version)` | Permanently pins exact artifact locations, `SHA-256` digests (worker bundle, ordered SQL migrations, and a **complete Frontend Asset Integrity Manifest** covering `remoteEntry.js` and **every** emitted JS/CSS chunk), build provenance, dependency lock, and cryptographic signature. **Contains no mutable channel field** so promotion never requires rebuilding artifacts. |
| **Layer 2B** | Signed Channel Promotion Record (`channel.json`) | Control Plane / Maintainer | **Mutable pointer** per channel (`dev` \| `preview` \| `stable`) | Signed record mapping a channel name to an exact Layer 2A `releaseId` + `SHA-256` digest, promotion timestamp, and approval metadata. Promoting `dev → preview → stable` updates only Layer 2B referencing the identical immutable digest. |
| **Layer 3** | Local Installation Record | Core Instance Local Registry (Core D1) | Managed by Installer / Reconciler | Maps logical resource names to provisioned physical resources and approved transport endpoints, plus `desired` vs `observed` state. **Never stores secrets.** |

---

## 3. Source Manifest v1 Schema Groups (`app.manifest.json`)

Every compliant WebbiOS App declares 12 standardized sections using unified contract identifiers (`contractId` + `versionRange` in `dependencies`, and `contractId` + `version` in `exports`):

1. **`schemaVersion`:** Explicit SemVer contract version (e.g., `"1.0.0"`). Unknown major versions fail closed.
2. **`identity`:** Unique `slug` (lowercase DNS-safe pattern `^[a-z][a-z0-9-]{1,31}$`), display `name`, SemVer `version`, `publisher`, and `license`.
3. **`compatibility`:** Required SemVer ranges for `core`, `sdk`, and `ui`, plus `minInfraProfile` (`"free"` | `"standard"` | `"scale"`).
4. **`dependencies`:** Split into `required` and `optional` arrays; each entry specifies provider `slug`, canonical **`contractId`**, and SemVer **`versionRange`** (never referencing another App's internal tables).
5. **`frontend`:** Module Federation `remoteName`, `entryFile` (`"remoteEntry.js"`), `exposes` map, Dashboard `routes`, and `shared` dependency ranges.
6. **`backend`:** `workerEntry`, declared `transportCapabilities` (`"https-custom-domain"` | `"service-binding"` | `"wfp-dispatch"`), `readinessPath`, and explicit `routes` split into `public` and `admin` allowlists.
7. **`permissions` & `capabilities`:** Strictly namespaced `permissions` (`<slug>.<resource>.<action>`) and declared runtime `capabilities` (e.g., broker calls, R2 media).
8. **`menus`:** Declarative Dashboard navigation items (`id`, `labelKey`, `route`, `icon`, `permissionSlug` — UI visibility only, never server authorization).
9. **`resources`:** Logical resource declarations (`d1`, `r2`, `kv`, `queues` — **zero physical IDs**). Stateless Apps omit `d1`.
10. **`migrations`:** `engine` (`"d1-sqlite"`) and `ordered` array of `{ id, path }` (exact `sha256` digests pinned in Layer 2A).
11. **`lifecycle`:** `readinessPath`, `readinessTimeoutMs`, `disablePolicy`, and mandatory default `uninstallDataPolicy: "retain"`.
12. **`exports`:** Versioned inter-app service contracts using canonical **`contractId`**, SemVer `version`, `routePrefix`, and `schemaRef`.

### Complete 12-Group Illustrative Example (`v1.0.0` — Target Schema)

```json
{
  "schemaVersion": "1.0.0",
  "identity": {
    "slug": "sample-app",
    "name": "Sample App",
    "version": "1.0.0",
    "publisher": "first-party",
    "license": "AGPL-3.0-only"
  },
  "compatibility": {
    "core": ">=3.0.0 <4.0.0",
    "sdk": ">=3.0.0 <4.0.0",
    "ui": ">=3.0.0 <4.0.0",
    "minInfraProfile": "free"
  },
  "dependencies": {
    "required": [
      { "slug": "core-directory", "contractId": "core-directory.accounts.v1", "versionRange": "^1.0.0" }
    ],
    "optional": [
      { "slug": "notifier", "contractId": "notifier.dispatch.v1", "versionRange": "^1.0.0" }
    ]
  },
  "frontend": {
    "remoteName": "webbiosSampleApp",
    "entryFile": "remoteEntry.js",
    "exposes": { "./App": "./src/App.tsx" },
    "routes": ["/apps/sample-app/*"],
    "shared": { "react": "^19.0.0", "@webbios/sdk": "^3.0.0", "@webbios/ui": "^3.0.0" }
  },
  "backend": {
    "workerEntry": "api/dist/index.js",
    "transportCapabilities": ["https-custom-domain"],
    "readinessPath": "/_internal/ready",
    "routes": {
      "public": [{ "method": "GET", "path": "/v1/public/catalog" }],
      "admin": [{ "method": "*", "path": "/v1/items/*" }]
    }
  },
  "permissions": [
    { "slug": "sample-app.items.read", "description": "Read items" },
    { "slug": "sample-app.items.write", "description": "Create or update items" },
    { "slug": "sample-app.public.read", "description": "Read public catalog" }
  ],
  "capabilities": ["inter-app.broker"],
  "menus": [
    { "id": "sample-items", "labelKey": "sample.menu.items", "route": "/apps/sample-app", "icon": "Box", "permissionSlug": "sample-app.items.read" }
  ],
  "resources": {
    "d1": { "logicalName": "primary", "required": true },
    "r2": [],
    "kv": [],
    "queues": []
  },
  "migrations": {
    "engine": "d1-sqlite",
    "ordered": [
      { "id": "0001_init_items", "path": "api/migrations/0001_init_items.sql" }
    ]
  },
  "lifecycle": {
    "readinessPath": "/_internal/ready",
    "readinessTimeoutMs": 5000,
    "disablePolicy": "block-traffic",
    "uninstallDataPolicy": "retain"
  },
  "exports": [
    { "contractId": "sample-app.items.v1", "version": "1.0.0", "routePrefix": "/v1/items", "schemaRef": "contracts/items.v1.openapi.json" }
  ]
}
```

---

## 4. Fail-Closed Validation Rules

Before any package is accepted into a release registry or installation plan, validators must reject (fail closed) on any of the following:
- Invalid JSON Schema or unrecognized `schemaVersion`.
- Presence of forbidden fields: physical Cloudflare IDs (Account/Zone/D1/KV IDs), hardcoded external URLs intended for privileged gateway dispatch, embedded secrets/tokens, or arbitrary lifecycle shell scripts.
- Permission slug or route prefix outside the App's own `<slug>` namespace.
- Digest mismatch between Signed Release Descriptor and downloaded artifacts, invalid signature, or attempt to overwrite an already published `(slug, version)`.
- Missing Core/SDK/UI compatibility or unsatisfied required infrastructure profile.

---

## 5. Dependency Resolution & Lock Rules

1. **Deterministic DAG Resolution:** Given an instance's installed apps and a candidate release, the planner builds a directed acyclic graph (DAG) of `required` contract dependencies and emits an immutable **Installation Plan Lock** containing exact versions and `SHA-256` digests.
2. **Cycle & Conflict Rejection:** Any cycle or incompatible version range in the `required` graph aborts planning before execution.
3. **Optional Dependency Degradation:** Missing or disabled `optional` providers do not block installation; consumer Apps must check runtime availability and degrade gracefully.
4. **Single Active Version per Instance:** Each App has at most **one** active version per instance. Side-by-side deployment is permitted only transiently for update verification or rollback staging.
5. **Reverse-Dependency Protection:** Disabling or uninstalling an App is blocked if any currently `active` App holds a `required` dependency on one of its exported contracts, unless an operator explicitly approves a sequenced plan.
6. **No Implicit Deployment or Privilege Escalation:** Dependency resolution never silently deploys unapproved Apps or grants new permissions without explicit operator approval of the exact plan and privilege diff.

---

## 6. Versioned Inter-App Service Contracts

- **API-Only Sharing:** Apps communicate solely through versioned HTTP/JSON service contracts mediated by the Core Broker/Gateway (never via shared SQL queries or cross-D1 bindings).
- **Synchronous-First Default:** Standard request/response HTTPS APIs with bounded timeouts and safe retries for idempotent reads.
- **Idempotent Mutations:** Every state-changing inter-app command must require and enforce an `Idempotency-Key` header.
- **Explicit Event/Outbox Usage:** Asynchronous queues or outbox patterns are introduced only where business workflows require decoupling; distributed cross-D1 ACID transactions are **not** assumed.
- **Contract Testing & Compatibility:** Non-breaking additions stay within the same major contract version (`v1`); breaking changes require a new major version (`v2`) and explicit migration planning.

---

## 7. Normative Contract Specification — Source Manifest Schema `v2.0.0`, Broker User Proof & App Audit Events (`v2.0.0 — OFFICIAL — EFFECTIVE`)

> **STATUS: `v2.0.0 — OFFICIAL — EFFECTIVE` (Effective `07/12/2026`):** This section is ratified as **`v2.0.0 — OFFICIAL — EFFECTIVE`** for Generic App Gateway v2 and Core Broker. It is a **breaking contract** relative to `v1.0.0` (NOT a backward-compatible patch).
> - **Historical `v1.0.0` Preservation & Superseded Scope:** `Sections 1–6` above remain preserved verbatim for historical/pre-gateway baseline reference and unchanged Layer 2A Signed Release Descriptors (historically retrievable at `main` commits `f6e87a5ff318e98adc673ee534510a2f3bb41325` and `c729d38e46c1383edaf7e5f6ad8ecc6dba0a8e7c`). For Generic App Gateway v2 and Core Broker, `Section 7` (`v2.0.0`) supersedes `v1.0.0`'s source manifest route schema (§3).
> - **No Implicit Migration or Scope Inference:** Core and validators must **never** auto-convert `v1.0.0` manifests to `v2.0.0`, must **never** infer missing route scopes, and must **never** mutate already-signed Release Descriptors or legacy records.
> - **Gateway v2 Eligibility (Fail-Closed):** Installations carrying `schemaVersion: "1.0.0"` or any unknown `schemaVersion` are **ineligible for Generic Gateway v2** and **fail closed** at the Generic Gateway boundary (`apps/api/src/routes/gateway.ts`). Legacy routes outside Generic Gateway (`/v1/admin/crm/*`, `/v1/public/wiki-*`, `/v1/public/settings`, `/v1/admin/*`) remain unaffected.
> - **Adjacent Contracts:** Layer 2A Signed Release Descriptor (`wb-release-descriptor+jwt`, `schemaVersion: "1.0.0"`) remains `OFFICIAL — EFFECTIVE` unchanged. Canonical Foundation Delegation JWT (`wb-delegation+jwt` — `TTL <= 60s`, `clock skew <= 5s`, mandatory `epoch`), Broker Client Assertion (`wb-broker-assertion+jwt`, `TTL <= 30s`), and Core actor semantics are governed by [`AUTH_RBAC_AND_DATA_ISOLATION.md`](AUTH_RBAC_AND_DATA_ISOLATION.md) Section 6 (`v1.1.0 — OFFICIAL — EFFECTIVE`).

### 7.0. Top-Level `AppManifestV2` Normative Field Checklist (`As-Built` in `manifest-validator.ts`)

Every `app.manifest.json` claiming `schemaVersion: "2.0.0"` must pass fail-closed structural validation (`apps/api/src/foundation/manifest-validator.ts:validateAppManifestV2`), rejecting any forbidden secret, shell-hook, or infrastructure-ID field:

| Top-Level Group | Normative Requirement (`As-Built` Verified) |
| :--- | :--- |
| `schemaVersion` | Exact string `"2.0.0"` (`"1.0.0"` or unknown fails closed for Gateway v2). |
| `identity` | Required `slug` (`^[a-z][a-z0-9-]{1,31}$`, never in reserved set `{core, system, admin, public, broker, gateway}`), non-empty `name`, valid SemVer 2.0.0 `version`, non-empty `publisher` and `license`. |
| `compatibility` | Required `minInfraProfile` (`"free" \| "standard" \| "scale"`) and explicit SemVer ranges for `core`, `sdk`, and `ui`. |
| `dependencies` | Required arrays `required[]` and `optional[]`; each entry declares valid `slug` (`"core"` or non-reserved slug), `contractId`, `versionRange`, and optional non-empty non-wildcard `serviceScopes[]` namespaced under `<dep.slug>.`. |
| `permissions` | Required array of unique, non-wildcard scope objects (`slug` matching `^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$` under `<identity.slug>.`). |
| `capabilities` & `menus` | Required arrays; calling Core Broker requires `"inter-app.broker"` in `capabilities`. |
| `resources` & `migrations` | Required `resources` object; `migrations` must declare `engine: "d1-sqlite"` and `ordered[]` array. |
| `lifecycle` | Required `disablePolicy: "block-traffic"`, `uninstallDataPolicy: "retain"`, and `readinessPath` starting with `"/"`. |
| `backend` *(when present)* | Required `workerEntry`, non-empty `transportCapabilities` subset of `{"https-custom-domain", "service-binding", "wfp-dispatch"}`, `readinessPath` starting with `"/"`, and strict `routes` object (`ManifestRoutesAllowlistV2` below). |

### 7.1. Normative Route Policy Schema (`backend.routes` & `routes_allowlist_json`)

In `schemaVersion: "2.0.0"`, `backend.routes` and the synced Local Registry column `wb_local_installations.routes_allowlist_json` replace untyped/wildcard route entries with strict, explicit route authorization entries:

```ts
type GatewayAdminHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type GatewayPublicHttpMethod = 'GET' | 'HEAD';
type BrokerAuthMode = 'service_only' | 'user_delegated';

interface DelegatedBrokerGrantV2 {
  target: string;                   // "core" or declared non-self dependency slug
  method: GatewayAdminHttpMethod;   // Explicit uppercase HTTP method ONLY
  path: string;                     // Canonical origin-form target route pattern
  scopes: string[];                 // Non-empty explicit <target>.* scopes
}

interface ManifestRoutePolicyV2 {
  method: GatewayAdminHttpMethod;   // Explicit HTTP method ONLY; "*" is FORBIDDEN
  path: string;                     // Canonical origin-form route pattern
  requiredScopes: string[];         // Non-empty explicit scopes declared in manifest.permissions[].slug
  delegatedBrokerGrants?: DelegatedBrokerGrantV2[]; // Optional, max 1 explicit grant per admin route in Foundation v2.0.0
}

interface ManifestPublicRoutePolicyV2 {
  method: GatewayPublicHttpMethod;  // Strictly GET or HEAD ONLY (no public mutations)
  path: string;                     // Canonical origin-form route pattern
  requiredScopes: string[];         // Non-empty explicit <slug>.public.* scopes in manifest.permissions[].slug
}

interface ManifestBrokerRoutePolicyV2 {
  method: GatewayAdminHttpMethod;   // Explicit uppercase HTTP method ONLY; "*" is FORBIDDEN
  path: string;                     // Canonical origin-form route pattern
  requiredScopes: string[];         // Non-empty explicit scopes declared in manifest.permissions[].slug
  authModes: BrokerAuthMode[];      // Non-empty unique allowlist ("service_only" | "user_delegated")
}

interface ManifestRoutesAllowlistV2 {
  public: ManifestPublicRoutePolicyV2[];
  admin: ManifestRoutePolicyV2[];
  broker?: ManifestBrokerRoutePolicyV2[];
}

interface ManifestDependencyV2 {
  slug: string;                     // "core" or valid non-reserved provider App slug
  contractId: string;
  versionRange: string;
  serviceScopes?: string[];         // Optional explicit <slug>.* scopes required for service_only Broker calls
}
```

### 7.2. Fail-Closed Validation & Runtime Matching Rules (`v2.0.0 OFFICIAL`)

1. **Explicit HTTP Method Allowlist (No Wildcard Method, No Implicit `HEAD` Fallback):**
   - `admin` routes allow only `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`.
   - `public` routes allow only `GET` and `HEAD` (mutations on `/v1/public/apps/:slug/*` are forbidden fail-closed).
   - Wildcard `"method": "*"` is **rejected fail-closed** in both validator and runtime Gateway.
   - `HEAD` is **not** implicitly satisfied by a `GET` rule; an App must declare `HEAD` explicitly if it serves `HEAD`.
2. **Mandatory Non-Empty `requiredScopes` Bound to `manifest.permissions`:**
   - Every route entry must declare `requiredScopes` with `length >= 1` unique, non-wildcard tokens matching `^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$`.
   - Every scope in `requiredScopes` must exist in `manifest.permissions[].slug` and belong to the App's own `<slug>.` namespace.
   - Every scope in `routes.public[].requiredScopes` must start with `<slug>.public.` (never admin/write scopes), aligning directly with `createAnonymousPublicPrincipal()` in the Foundation JWT Contract.
3. **Unified Canonical Path Pattern Grammar (Shared by Validator, Matcher & Forwarding):**
   - Must start with a single `/` (origin-form); no whitespace/control chars, `//`, `\`, `?`, `#`, `.` / `..` segments, or percent-encoded delimiters/dots (`%2e`, `%2f`, `%5c`, `%00`); no trailing `/` except exact `"/"`.
   - Each segment must be either:
     - a literal segment (`^[a-zA-Z0-9._-]+$`, never `.` or `..`),
     - a single-segment named parameter `:<name>` (`^:[a-zA-Z][a-zA-Z0-9_]{0,31}$`), or
     - a terminal multi-segment wildcard `*` permitted **only** as the final segment (`/*`, matching one or more concrete segments; e.g., `/v1/items` and `/v1/items/*` are disjoint).
4. **Overlapping / Ambiguous Route Rejection:**
   - Within the same `(group: public | admin, method)`, any two patterns capable of matching the same concrete request pathname (e.g., `/v1/items/:id` vs `/v1/items/export`, `/v1/items/:id` vs `/v1/items/*`, or duplicate routes) must be **rejected fail-closed** so route authorization is deterministic and unambiguous.
5. **All-Required-Scopes & Least-Privilege Delegation:**
   - On authenticated `/v1/apps/:slug/*`, Core computes the caller's authoritative effective scopes intersected with `manifest.permissions[].slug` (`owner` receives explicit declared non-wildcard manifest permissions only; API keys never expand `*` wildcards).
   - Authorization succeeds **only** if **every** scope in `matchedRoute.requiredScopes` is present in the caller's effective scopes (a merely non-empty caller scope set is **insufficient**).
   - Core mints the short-lived ES256 Delegation JWT (`TTL` default `45s`, max `60s`) with `scope = matchedRoute.requiredScopes` (least privilege), `iss` bound to Core Instance, `aud` set to the exact provisioned hostname from `wb_provisioned_hosts`, carried in `X-WebbiOS-Delegation`.
6. **Registry Consistency Check:**
   - At runtime, Gateway reads `manifest_json` and `routes_allowlist_json` together with `observed_version`, `observed_digest`, `revocation_epoch`, and `origin_host` from the single atomic active-route JOIN. Any missing/malformed manifest, `schemaVersion !== "2.0.0"`, mismatch against `slug`/`observed_version`, or drift between `manifest_json.backend.routes` and `routes_allowlist_json` fails closed.

### 7.3. Core Broker & User Delegation Policy Extensions (`v2.0.0 — OFFICIAL — EFFECTIVE`)

> **STATUS: `v2.0.0 — OFFICIAL — EFFECTIVE`:** Extensions below form part of normative **Manifest Schema `v2.0.0`** for Core Broker. They do **not** alter Layer 2A Release Descriptor (`schemaVersion: "1.0.0"`), Canonical Delegation JWT (`wb-delegation+jwt`), or Broker Client Assertion (`wb-broker-assertion+jwt`, `aud: "wb-core-broker"`, `TTL ≤ 30s`) governed by [`AUTH_RBAC_AND_DATA_ISOLATION.md`](AUTH_RBAC_AND_DATA_ISOLATION.md) (`v1.1.0 — OFFICIAL — EFFECTIVE`).

1. **Reserved Platform Slugs:** Installed Apps in `v2.0.0` must never use reserved slugs (`core`, `system`, `admin`, `public`, `broker`, `gateway`). `target = "core"` is reserved exclusively for minimal Core-hosted Broker capabilities (`POST /v1/broker/core/audit/events` first; `core/me` and `users/:id` deferred).
2. **Explicit Broker Target Routes (`backend.routes.broker[]`):**
   - Optional array on `backend.routes` (defaults to `[]` when omitted).
   - Each entry declares `{ method: GatewayAdminHttpMethod, path: string, requiredScopes: string[], authModes: Array<'service_only' | 'user_delegated'> }`.
   - Same fail-closed rules as `admin[]`: explicit uppercase HTTP methods (no `"*"`, no implicit `HEAD` fallback), unified canonical path grammar, no overlapping rules per method, non-empty `requiredScopes` declared in `manifest.permissions[].slug`, and non-empty unique `authModes`.
3. **Explicit `service_only` Dependency Grants (`dependencies.{required,optional}[].serviceScopes?`):**
   - Optional array of explicit non-wildcard scopes namespaced under `<dependency.slug>.` (`core.audit.write` for `slug: "core"`, `contractId: "core.audit.v1"`).
   - Required whenever an App calls a target Broker route or Core capability in `service_only` mode (caller must also declare `"inter-app.broker"` in `capabilities`).
4. **Explicit Gateway-to-Broker User Delegation Grants (`backend.routes.admin[].delegatedBrokerGrants?`):**
   - Optional array (at most `1` explicit grant per admin route in Foundation `v2.0.0`) declaring `{ target: string, method: GatewayAdminHttpMethod, path: string, scopes: string[] }`.
   - `target` must match a declared dependency slug (`"core"` or target App slug) and `capabilities` must include `"inter-app.broker"`.
   - Core Gateway issues a dedicated short-lived ES256 **`wb-broker-user-proof+jwt`** (`header`: `alg: "ES256"`, `typ: "wb-broker-user-proof+jwt"`, `kid`; `claims`: `iss`, `aud: "wb-core-broker"`, `inst`, `caller`, `caller_epoch`, `src_method`, `src_route`, `grant_fp`, `target`, `target_method`, `target_route`, `auth_src: "core-session-jwt"`, `sub`, `sid`, `scope`, `iat`, `exp`, `jti`; `TTL ≤ min(30s, remaining session lifetime)` — API keys and anonymous callers never receive user proofs) on `X-WebbiOS-Broker-Proof` **only** after authoritative user authentication/authorization and when the caller holds all intersected scopes.
   - **Mandatory Canonical Source Route & Grant Binding (`F-R9-01`):** Every `wb-broker-user-proof+jwt` **must** carry `src_method`, `src_route` (canonical source admin route pattern), and `grant_fp` (deterministic 64-hex SHA-256 fingerprint over `{ v: 1, src_method, src_route, src_scopes, grant_target, grant_method, grant_route, grant_scopes }`). Proof verification fails closed by default on any missing, malformed, or mismatched source binding. At Broker time, Core revalidates the **exact** current source admin route (`src_method`, `src_route`) and recomputes `grant_fp` against authoritative D1 manifest policy (never falling back to an alternate route's grant, even if `revocation_epoch` has not changed).
   - **Normative `wb-broker-user-proof+jwt` Envelope (`v2.0.0 OFFICIAL`):**

     | Element | Location | Normative Value / Constraint | Fail-Closed Rule |
     | :--- | :---: | :--- | :--- |
     | `alg` / `typ` / `kid` | Header | `alg: "ES256"`, `typ: "wb-broker-user-proof+jwt"`, active Core `kid` | Reject substitution with `wb-delegation+jwt` or `wb-broker-assertion+jwt` (`401`/`403`). |
     | `iss` / `aud` / `inst` | Payload | Core issuer, `aud: "wb-core-broker"`, bound instance ID | Must match Core instance exactly; prevents cross-instance replay. |
     | `caller` / `caller_epoch` | Payload | Calling App slug and caller's authoritative `revocation_epoch` | Must equal `assertion.callerService` and current active D1 `revocation_epoch`. |
     | `src_method` / `src_route` / `grant_fp` | Payload | Canonical source admin route & 64-hex SHA-256 grant fingerprint | Must match exact live manifest route and freshly recomputed `grant_fp` (`403`). |
     | `target` / `target_method` / `target_route` | Payload | Exact broker destination (`"core"` or dependency slug) and route | Prevents confused-deputy redirection to another target or method (`403`). |
     | `auth_src` / `sub` / `sid` / `scope` | Payload | `auth_src: "core-session-jwt"`, active `wb_users.id`, active `wb_sessions.id`, intersected non-empty scopes | Never minted for API keys or anonymous callers; revalidated against Core D1 before dispatch. |
     | `iat` / `exp` / `jti` | Payload | `TTL <= min(30s, remaining session lifetime)`, `clock skew <= 5s`, unique replay ID | Single-use atomic consumption on mutations (`409 PROOF_REPLAY_DETECTED` on replay); no fallback to `service_only` on invalid or empty proof (`401 EMPTY_USER_PROOF`). |

   - **Atomic Consumption & Post-Consume Recheck (`F-R9-02`):** At Core Broker, mutations consume the proof single-use atomically before any side effect using an isolated replay namespace (`__wb_user_proof__:<callerSlug>`) disjoint from App-controlled assertion JTIs, require `Idempotency-Key` (replay guard ≠ durable idempotency; timeout does not imply upstream rollback or exactly-once delivery), and clamp outbound `wb-delegation+jwt` TTL atomically to `min(45s, remaining proof lifetime, remaining session lifetime)`. Immediately after awaited proof consumption and before any audit write or upstream dispatch, Broker re-verifies proof expiry, authoritative session expiry, outbound token expiry, client cancellation, and fresh remaining shared I/O budget; if expired or aborted after consumption, Broker fails closed with zero side effects while preserving the consumed replay record.
5. **Minimal Core Capability — App-Declared Audit Events (`POST /v1/broker/core/audit/events`, `v2.0.0 OFFICIAL` — `F-R9-03`):**
   - Requires `core.audit.write`, `Idempotency-Key`, and bounded payload `≤ 4 KiB`. Core determines `user_id` (`null` for `service_only`, verified `proof.sub` for `user_delegated`), namespaces `resource_type` as `app:<callerSlug>:<resourceType>` and `action` as `app_event:<action>`, and tags `event_source: "app_declared"`.
   - **Strict Finite Allowlist Schema (No Free-Form Business Text / `resourceTitle` Removed):** Top-level accepts only `{ action, resourceType, resourceId?, metadata? }`. `action` and `resourceType` are restricted to explicit finite technical enums (`record.{created,updated,deleted,archived,restored,exported}`, `job.{started,completed,failed}`, `sync.{completed,failed}`, `webhook.{dispatched,failed}`, `config.updated`; resource types `record`, `document`, `item`, `batch`, `job`, `sync`, `webhook`, `config`, `export`, `attachment`; Core security actions such as `auth.*`, `session.*`, `key.*`, `revoke`, `app_event:*` are rejected `403`). `resourceId` is an optional opaque technical identifier (`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$`, no whitespace/punctuation and rejecting `wb_sk_` / `eyJ` credential prefixes). `metadata` is an optional **flat** object allowing only explicit finite technical keys (`outcome` enum: `success|failure|denied|partial|queued`; `reasonCode` enum: `OK|CREATED|UPDATED|DELETED|NO_OP|VALIDATION_FAILED|CONFLICT|NOT_FOUND|RATE_LIMITED|UPSTREAM_ERROR|TIMEOUT|POLICY_DENIED`; bounded integers `httpStatus` `100..599`, `durationMs` `0..3600000`, `itemCount` `0..1000000`, `retryCount` `0..100`; and boolean `dryRun`). Unknown keys, nested objects/arrays, free-form fields (`resourceTitle`, notes, PII/secret keys), or out-of-range values are rejected fail-closed (`400`). Structural allowlisting minimizes accidental PII/secret persistence without claiming universal elimination of all possible PII (for example, if an App misuses an opaque `resourceId` slot).
   - **Normative Request/Persistence Summary (`v2.0.0 OFFICIAL`):**

     | Contract Aspect | Normative Requirement |
     | :--- | :--- |
     | **Endpoint & Auth** | `POST /v1/broker/core/audit/events` (`contractId: "core.audit.v1"`, route path `"/audit/events"`) via Core Broker (`X-WebbiOS-Broker-Assertion` required; `X-WebbiOS-Broker-Proof` required for `user_delegated`; spoofed identity headers and query parameters rejected `400`), scope `core.audit.write`, mandatory `Idempotency-Key` (`^[a-zA-Z0-9._-]{8,128}$`), body `<= 4 KiB` actual streamed bytes. |
     | **Reserved Security Denylist** | Rejects `403` for reserved prefixes (`auth.`, `session.`, `key.`, `role.`, `permission.`, `rbac.`, `security.`, `core.`, `admin.`, `system.`, `owner.`, `bootstrap.`, `app_event:`) and exact security actions (`login`, `logout`, `revoke`, `bootstrap`, `setup-owner`, `seed`, `token_mint`, `key_rotate`, `key_revoke`). |
     | **Stored Persistence** | Core derives `user_id` (`null` for `service_only`, `proof.sub` for `user_delegated`), `action = "app_event:" + action`, `resource_type = "app:" + callerSlug + ":" + resourceType`, and `event_source = "app_declared"`. |
     | **Failure Semantics** | `400` on schema/enum/unknown-key/nested-metadata/missing-idempotency-key/untrusted-header/query-param errors; `401` on missing/invalid/expired assertion or proof; `403` on missing `core.audit.write`, reserved/Core security action names, inactive caller, or grant drift; `405` on non-`POST`; `409` on replayed assertion/proof JTI; `413` on payload `> 4 KiB`; `503` on broker misconfiguration (`0` audit rows persisted on reject). |

### 7.4. Illustrative `backend.routes` Snippet (`v2.0.0 — OFFICIAL`)

```json
{
  "schemaVersion": "2.0.0",
  "backend": {
    "workerEntry": "api/dist/index.js",
    "transportCapabilities": ["https-custom-domain"],
    "readinessPath": "/_internal/ready",
    "routes": {
      "public": [
        { "method": "GET", "path": "/v1/public/catalog", "requiredScopes": ["sample-app.public.read"] }
      ],
      "admin": [
        { "method": "GET", "path": "/v1/items", "requiredScopes": ["sample-app.items.read"] },
        { "method": "GET", "path": "/v1/items/:id", "requiredScopes": ["sample-app.items.read"] },
        {
          "method": "POST",
          "path": "/v1/items",
          "requiredScopes": ["sample-app.items.write"],
          "delegatedBrokerGrants": [
            { "target": "core", "method": "POST", "path": "/audit/events", "scopes": ["core.audit.write"] }
          ]
        },
        { "method": "DELETE", "path": "/v1/items/:id", "requiredScopes": ["sample-app.items.write"] }
      ],
      "broker": [
        {
          "method": "GET",
          "path": "/v1/items/:id",
          "requiredScopes": ["sample-app.items.read"],
          "authModes": ["service_only", "user_delegated"]
        }
      ]
    }
  }
}
```

### 7.5. Cross-Module Boundary & Contract Consistency Notes (`v2.0.0 — OFFICIAL — EFFECTIVE`)

> **CROSS-MODULE ALIGNMENT:** This subsection records cross-module contract alignment across Gateway, Broker, Media, Minimal Theme Manager, and `@webbios/sdk`. **`Sections 1–6` preserve historical `v1.0.0`** (including unchanged Layer 2A Release Descriptor `schemaVersion: "1.0.0"`), and **`Section 7` is `v2.0.0 — OFFICIAL — EFFECTIVE`** (`07/12/2026`).

| Module / Surface | Contract Layer & Status | Boundary & Interoperability Rule |
| :--- | :--- | :--- |
| **Generic App Gateway** (`/v1/apps/:slug/*`, `/v1/public/apps/:slug/*`, `/v1/public/jwks`) | Consumes `OFFICIAL` `Manifest Schema v2.0.0`; mints `OFFICIAL` `wb-delegation+jwt` (`TTL ≤ 60s`) & `OFFICIAL` `wb-broker-user-proof+jwt` (`TTL ≤ 30s`) | Fails closed on `v1.0.0` manifests, unverified hosts, or policy drift. Authoritative D1 lookup per request (`zero` isolate cache); shared I/O deadline budget and bounded actual streamed body caps. |
| **Core Broker** (`/v1/broker/apps/:targetSlug/*`, `/v1/broker/core/audit/events`) | Verifies `OFFICIAL` `wb-broker-assertion+jwt` (`TTL ≤ 30s`) & `OFFICIAL` `wb-broker-user-proof+jwt` (`F-R9-01`/`F-R9-02`); enforces `OFFICIAL` App Audit Events (`F-R9-03`) | Disjoint route namespace from Gateway, Admin, and Public routes. Never falls back from invalid user proof to `service_only`; `/v1/broker/core/me` and `/v1/broker/core/users/:id` remain deferred. |
| **Media Security & Shared Body Guard** (`/v1/public/:folder/:file`, `/v1/admin/media/*`, `body-limit.ts`) | Operates on Core D1 (`wb_media.visibility` deny-by-default `'private'`) + Shared Body Guard (`readBoundedStreamBytes`, JSON depth guard) | Enforces `visibility === 'public'` AND explicit public asset policy (`no-store` / `private, no-store`); does **not** alter App Manifest, Delegation JWT, Broker Assertion, or Release Descriptor contracts. |
| **Minimal Theme Manager** (`/v1/admin/themes/*`, `wb_themes`, migration `0019`) | Inventory-only Core Admin API (`apps:view` / `apps:manage`); reuses `OFFICIAL` Layer 2A `wb-release-descriptor+jwt` (`schemaVersion: "1.0.0"`, `artifactType: "theme"`) unchanged | Themes are independent frontends and are **not** governed by App Manifest `v2.0.0` (a dedicated `theme.descriptor.json` remains separate). Server-trusted publisher public keys only; caller-supplied `deploymentRef` and `mappedDomain` remain unverified inventory metadata (`deploymentVerification: "NOT_VERIFIED"`, zero arbitrary fetch/deploy/DNS routing). |
| **DB-Independent SDK Middleware vs Legacy Auth (`@webbios/sdk`)** | `@webbios/sdk/server` implements ES256 `verifyDelegationJwt()` (with `epoch` floor & `TTL <= 60s`) & `requireDelegationScope()`; legacy `auth.ts` remains HS256 without stateful session revocation | New Apps must use DB-independent ES256 delegation middleware governed by [`AUTH_RBAC_AND_DATA_ISOLATION.md`](AUTH_RBAC_AND_DATA_ISOLATION.md) Section 6 (`v1.1.0 — OFFICIAL — EFFECTIVE`); legacy HS256 middleware remains isolated for backward compatibility only and is not authorized for new Apps. |

### 7.6. Effective Status, Superseded Clauses & Historical Retrieval

- **Effective Specification:** **`v2.0.0 — OFFICIAL — EFFECTIVE`** (`07/12/2026`). `Section 7` (`v2.0.0`) supersedes `v1.0.0`'s source manifest route schema (§3) for Generic App Gateway v2 and establishes the effective normative specifications for Manifest Schema `v2.0.0`, `wb-broker-user-proof+jwt`, and `POST /v1/broker/core/audit/events`. Layer 2A Signed Release Descriptor (`schemaVersion: "1.0.0"`) remains `OFFICIAL — EFFECTIVE` unchanged.
- **Historical `v1.0.0` Retrieval:** Preserved verbatim at `main` commits `f6e87a5ff318e98adc673ee534510a2f3bb41325` (`05/12/2026`) and `c729d38e46c1383edaf7e5f6ad8ecc6dba0a8e7c`.
- **Deferred / Not Verified Boundaries:** Ratification of `v2.0.0 — OFFICIAL — EFFECTIVE` does **not** unblock MFE runtime federation, does **not** enable `stable` channel promotion or self-approved downgrades, does **not** add `/v1/broker/core/me` or `/v1/broker/core/users/:id`, and does **not** claim live DEV verification or production readiness.

---

## 8. Generic First-Party Single-Bundle MFE Runtime Contract v1 (`v2.1.0 — OFFICIAL FOR LOCAL DEPENDENT ENGINEERING`)

> **STATUS: `v2.1.0 — OFFICIAL — EFFECTIVE FOR LOCAL DEPENDENT ENGINEERING` (Ratified `15/12/2026` — Maintainer Contract Ratification Decision, Pass with Limitations; Live MFE Deployment Hold Retained).**
> This section is a **backward-compatible additive specification** layered on top of `v2.0.0 — OFFICIAL — EFFECTIVE`. It does **not** modify any effective clause in `Sections 1–7`, does **not** change `schemaVersion: "2.0.0"` for existing backend-only manifests, and does **not** unlock Live MFE deployment or claim live production readiness. Independent first-party applications may rely on this ratified contract for local dependent engineering; live MFE delivery remains gated separately under an active Live MFE Hold pending target runtime validation, two-version App Independence proof, and maintainer release acceptance.

### 8.1. Optional Manifest Extensions (Backward-Compatible with `schemaVersion: "2.0.0"`)

1. **Menu Localization (`menus[].translations`):**
   - Each entry in `menus[]` may declare an optional `translations` map supporting `{ vi?: string; en?: string }` (plain text, `1..120` chars, no control characters or `<`/`>`).
   - `menus[].route` must remain confined under `/apps/<slug>` without path traversal, and `menus[].permissionSlug` must reference a permission declared in `permissions[]` of the same app (no implicit privilege grants).
   - On install/update commit, Core persists `menus[].translations` into `wb_menus.translations` and deletes stale non-system `wb_menus` rows for `app_slug` that are no longer declared in `menus[]`. Disable (`is_visible = 0`), enable (`is_visible = 1`), and uninstall (`DELETE`) behavior remain unchanged.
2. **Optional `frontend` Declaration (`mode: "single-bundle-sri"`):**
   - Apps providing a first-party Dynamic MFE declare:
     - `frontend.mode = "single-bundle-sri"`
     - `frontend.entryAssetPath = "frontend/remoteEntry.js"`
     - `frontend.publicEntryPath = "/_mfe/remoteEntry.js"`
     - `frontend.contractVersion = "1.0.0"`
   - Must simultaneously declare `GET /_mfe/remoteEntry.js` in `backend.routes.public` with `requiredScopes: ["<slug>.public.mfe"]` AND declare `<slug>.public.mfe` in `permissions[]`.

### 8.2. End-to-End Artifact Provenance, Single-Bundle Closure & Double Verification

1. **Non-Executing Offline Packaging & Pre-Activation Cloudflare Readiness Proof:**
   - The deterministic offline packager requires `--mfe-entry` whenever `app.manifest.json` declares `frontend.mode === "single-bundle-sri"` (while keeping backend-only packaging without `frontend` backward compatible) and hashes `frontend/remoteEntry.js` (`1..2 MiB`) into Layer 2A `assetIntegrityManifest["frontend/remoteEntry.js"]` with **zero candidate worker execution** in the signing/packaging process.
   - Enforces a **conservative fail-closed single-bundle JS profile** at both Packager (V8 classic-script parse check `new vm.Script()` with zero execution + conservative lexical scanner) and Core Gateway (matching conservative lexical scanner): valid UTF-8 with zero BOM/NUL bytes, zero standalone `import` or `export` keyword tokens (blocking static `import`/`export`, `export ... from`, dynamic `import(...)`, and `import.meta`), recursive template `${...}` scanning, zero `\u` Unicode code escapes, zero HTML comments, zero ASI-ambiguous leading slashes, balanced delimiters, and required `__WEBBIOS_MFE_REGISTRY__` identifier in code. Unsupported or unverifiable JS syntax is rejected fail-closed.
   - Requires `publisher === "first-party"`, explicit `frontend` v1.0.0 contract declaration, and verifies exact byte-for-byte embedded payload identity in `worker.mjs` offline (matching declared hash text alone is insufficient).
   - **Pre-Activation Served-Byte Gate (Executor on Target Runtime):** During the App install/update lifecycle, **before** signing or committing a `succeeded` `OperationReceipt` (before Core D1 flips `status = "active"`), the Executor's `verifyAppLiveReadiness` step probes `GET https://<originHost>/_mfe/remoteEntry.js` under durable budget & `redirect: "manual"`, enforces HTTP `200`, JavaScript MIME, bounded streaming read (`<= 2 MiB` before full buffering), and verifies WebCrypto `SHA-256(servedBytes) === assetIntegrityManifest["frontend/remoteEntry.js"]` (failing closed `APP_MFE_SERVED_DIGEST_MISMATCH` / `APP_MFE_SERVED_SIZE_INVALID` with zero `active` activation on drift). Backend-only releases without `frontend/remoteEntry.js` remain unchanged.
2. **Core Gateway Verified Serving (`GET /v1/public/apps/:slug/_mfe/remoteEntry.js`):**
   - Generic `/v1/apps/:slug/*` and `/v1/public/apps/:slug/*` routes retain `UNSAFE_EXECUTABLE_MIME_TYPES` blocking unchanged.
   - Strictly on `GET /v1/public/apps/:slug/_mfe/remoteEntry.js`, Core Gateway verifies authoritative D1 `wb_local_installations` + `wb_provisioned_hosts` (`status === "active"`, `inSync`, `publisher === "first-party"`, explicit `frontend.mode === "single-bundle-sri"` declaration, valid 64-hex `asset_integrity_json["frontend/remoteEntry.js"]`), fetches bounded bytes (`<= 2 MiB`, `redirect: "manual"`), verifies `SHA-256(bodyBytes)` server-side against D1 (failing closed `502 MFE_INTEGRITY_MISMATCH`) AND enforces the conservative single-bundle JS profile (`502 MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION` / `MFE_UNVERIFIABLE_BUNDLE_SYNTAX`), then emits `Content-Type: application/javascript; charset=utf-8`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, and single-origin `Access-Control-Allow-Origin: <CORE_ADMIN_ORIGIN>` when configured.

### 8.3. Least-Privilege Runtime Discovery, Registration & Trusted Host Bridge (`MfeHostBridgeV1`)

1. **Runtime Descriptor (`GET /v1/admin/apps/:slug/runtime`):**
   - Requires an authenticated human JWT session (API keys denied fail-closed) and authoritative active DB principal check.
   - Does **not** broaden `apps:view`: caller must be active DB `owner`, hold `apps:view`, or hold at least one namespaced permission declared in the installation's verified `manifest_json.permissions[]` (checked via D1 `wb_role_permissions` / `wb_user_permissions`).
   - Requires active `inSync` `first-party` installation, explicit `frontend.mode === "single-bundle-sri"` + public `/_mfe/remoteEntry.js` route declaration, active provisioned host matching `instanceId` and `observed_digest`, and valid 64-hex `asset_integrity_json["frontend/remoteEntry.js"]`.
   - Returns only minimal runtime binding fields (`slug`, `name`, `publisher`, `status`, `observedVersion`, `observedDigest`, `inSync`, `revocationEpoch`, `instanceId`, `mfe.{mode, contractVersion, entryAssetPath, publicEntryPath, gatewayEntryPath, integritySha256, integritySri}`) with `Cache-Control: private, no-store`.
2. **Deterministic Non-Circular Module Registration & Browser Loading:**
   - Dashboard loads the verified bundle via a serialized single `<script type="module" crossorigin="anonymous" integrity="sha256-...">` element without verify-then-refetch TOCTOU, Blob URLs, `eval`, or `'unsafe-inline'`.
   - Upon evaluation, the single-bundle MFE calls `window.__WEBBIOS_MFE_REGISTRY__.register(appSlug, { contractVersion: "1.0.0", mount(container, host), unmount?(container) })` (non-circular: the bundle does **not** embed its own SHA-256 hash).
   - Host binds the registered module to `(appSlug, integritySha256)` in a bounded verified module cache so same-release remount/reopen, sub-route navigation, and locale switches work cleanly with browser ES module URL caching, while version upgrades (`v1 -> v2`) carry a new `integritySha256` and `?v=<sha12>` URL and load fresh SRI-verified bytes.
3. **Host Bridge Capabilities (`MfeHostBridgeV1`) & Honest Security Boundary:**
   - `MfeHostBridgeV1` exposes `{ contractVersion: "1.0.0", appSlug, observedVersion, observedDigest, subPath, locale, signal, user, navigate, request, formatCurrency, formatDate }`:
     - `request()` routes strictly through `/v1/apps/:slug/*` via scoped SDK transport, chains `host.signal` for automatic abort on unmount/revocation, strips caller-supplied `Authorization`/`Cookie`/`X-WebbiOS-*` headers, never hands out raw JWT/refresh tokens, and never weakens `/v1/admin` confinement.
     - `locale` (`"vi" | "en"`), `formatCurrency()`, and `formatDate()` provide generic VI/EN localization and business formatting primitives.
     - `user` exposes read-only `{ id, role, permissions }` for UI visibility only (server remains the sole authorization enforcement boundary).
   - **Honest Boundary & Bounded Lifecycle:** First-party MFE code executes in the host origin/DOM and is **trusted code, not a security sandbox**. Mount execution is bounded (`10s` mount deadline -> `MFE_MOUNT_TIMEOUT`), per-generation DOM scopes isolate delayed/late-resolving stale mounts from active mounts, async cleanup is bounded (`2s`, absorbing errors), initial/retry/heartbeat runtime checks enforce an `8s` bounded deadline (`MFE_RUNTIME_CHECK_TIMEOUT`) and never reuse a revoked/stale descriptor on remount when the runtime check is unavailable. Active-tab revocation is **bounded** (`30s` heartbeat + `visibilitychange` + `401/403/503` trap aborting `host.signal`, invoking bounded `unmount()`, and clearing DOM), **not** instant revocation and **not** an isolation guarantee against arbitrary script side effects.
   - **Styling & CSP:** MFE UI uses documented stable host Tailwind style primitives/classes without inline `<style>` tags or broad CSP relaxation (`style-src 'self'`; live `script-src 'self' <apiOrigin>` signer policy update remains gated separately outside local contract scope).

---

## 9. Target Addendum — AI-Native Capability, Risk & Revision Metadata (`OFFICIAL — EFFECTIVE UPON COMPLETED MAINTAINER INTEGRATION & VERIFICATION`)

> **STATUS: `TARGET ADDENDUM — EFFECTIVE UPON COMPLETED MAINTAINER INTEGRATION & VERIFICATION (NOT YET IMPLEMENTED)`.** Effective Sections 1–8 (`v2.0.0` / `v2.1.0`) remain authoritative until completed integration and verification. All fields below are **backward-compatible additive extensions** on top of `schemaVersion: "2.0.0"` — no new Manifest major version (`v3.0.0`) is required for headless or AI-ready Apps. Existing backend-only manifests (omitting `frontend` and declaring `menus: []`) already pass Core manifest validation (`As-Built`).

### 9.1. App UI Experience Modes (`Target`)
Future business Apps select the lightest experience mode appropriate to their workflow (preserving existing full-page `single-bundle-sri` App screens):
- **`headless`:** Omits `frontend` and declares `menus: []`; exposes scoped OpenAPI/JSON Schema APIs consumed by the Workspace, shared components, or external clients.
- **`shared-component`:** Exposes APIs plus lightweight view/schema hints rendered by the Workspace's approved shared component set (lists, forms, diffs, approval cards) without bundling a custom full-page MFE.
- **`specialist-editor`:** Declares an explicit dedicated editor route/MFE (e.g., rich long-form article editor) for high-density workflows where generic views are insufficient.

### 9.2. Admin Capability, Action Risk, AI Guardrails & Permission Metadata (`As-Built` on `schemaVersion: "2.0.0"`)
All metadata below lives directly in `app.manifest.json` (single source of truth; schema version stays `2.0.0`). Older Apps omitting these optional fields remain fully supported on install, update, and rollback.

1. **Admin Route Declarations (`backend.routes.admin[]`):**
   - `summary` (`{ vi: string, en: string }`, optional): One plain-text sentence describing what this route does. Returned by `GET /v1/admin/workspace/capabilities` after control-character stripping and length bounding.
   - `risk` (`"read_only" | "write_low" | "write_consequential"`, declared directly on manifest routes — not via OpenAPI `x-webbios-risk`):
     - `read_only`: Side-effect-free query (`GET`/`HEAD`).
     - `write_low`: Private, free, reversible mutation (e.g., saving a draft).
     - `write_consequential`: High-impact mutation — spends money, is visible to the public, deletes, overwrites irreversibly, changes permissions/settings, or speaks in a person's name. Requires explicit human confirmation before AI execution.
   - `aiReadable` (`boolean`, explicit `true` or `false` on `read_only` routes): Whether the AI Workspace may read this route. Private conversations and customer data must declare `aiReadable: false`.
   - `aiBlocked` (`boolean`, optional on any admin route): When `true` (or any non-boolean value, fail-closed), the AI may **never** invoke this route even with human approval (e.g., API keys, spending limits, pricing tables, user autosaved drafts, and AI self-invocation).
   - `ownerOnly` (`boolean`, optional): Restricts route execution and capability discovery to the instance Owner. Non-owners never receive `ownerOnly` routes from `GET /v1/admin/workspace/capabilities`.
   - `responseMode` (`"stream-sse"`, optional): Marks SSE streaming routes handled by the Core Gateway.
   - `delegatedBrokerGrants` (optional array): Declares explicit inter-App Broker routes the App may call on behalf of the request.

2. **Permission Declarations (`permissions[]`):**
   - `slug`: Required unique `<slug>.*` scope token (no wildcards).
   - `description`: Plain-text fallback description.
   - `names` (`{ vi: string, en: string }`, optional): Localized display name shown in Roles, Users, and API Keys screens.
   - `descriptions` (`{ vi: string, en: string }`, optional): Localized administrator description.
   - `audience` (`"person" | "system"`, optional): `"person"` for human-assignable permissions; `"system"` for machine/broker-only permissions hidden from human Roles, Users, and API Keys screens.
   - `ownerOnly` (`boolean`, optional): Indicates the permission only works for the instance Owner; Dashboard screens display `"Chỉ chủ sở hữu dùng được"` / `"Only the owner can use this"`.
   - On App install or update, Core updates `name`, `description`, and sanitized `translations` in `wb_permissions` in place while preserving `id` and `slug` so existing role and user grants are never altered. Permissions an App no longer declares are hidden from new-grant lists without being deleted or revoked.

3. **Identity Presentation & Workspace / Infrastructure Extensions (`2.0.0`):**
   - `identity.developerName` (`string`, optional): Display name of the developer/organization shown in App Store cards (never alters `identity.publisher` trust class).
   - `identity.descriptions` (`{ vi?: string, en?: string }`, optional): Localized store descriptions shown in App Store and App details.
   - `workspace.experienceMode` (`As-Built`): `"headless" | "shared-component" | "specialist-editor"`.
   - `workspace.textHandoff` (`As-Built`): `{ enabled: true, subPath, requiredPermission, maxChars? }` — fail-closed text handoff into a single-bundle SRI MFE pane.
   - `workspace.sourceLinks` (`As-Built`): `{ enabled: true, listRoute, openSubPathTemplate, requiredPermission }` — fail-closed conversation-to-record linking.
   - `workspace.activityFeed` (`As-Built`): `{ enabled: true, listRoute, openSubPathTemplate?, requiredPermission, elevatedListRoute?, elevatedPermission?, actions[] }` — fail-closed Timeline feed and bounded actions.
   - `workspace.imageReceiver` (`Target` — not yet implemented): `{ enabled: true, routeTemplate, requiredPermission, label: { vi, en } }` — planned fail-closed contract allowing a picture in Workspace chat to be sent to a linked App record.
   - `publicAddress` (`As-Built`): `{ suggestedLabel, purpose: { vi, en } }` — optional custom public hostname hint.
   - `resources.ai` (`As-Built`): `{ binding: "AI", required: boolean }` — optional Cloudflare Workers AI binding declaration.
   - `backend.adminSchemaRef` (`Target`, optional): Pointer to archive-packaged OpenAPI 3.1 contract (`contracts/*.admin.openapi.json`).

### 9.3. Revision-Bound Approval & Optimistic Concurrency Contract (`Target`)
For content or stateful workflows supporting AI-assisted drafting and human publication approval:
1. **Authoritative Revision Identity & Strong ETag:** Stateful domain reads and mutations return an immutable `revision_id`, a server-computed `content_sha256` digest, and an **RFC 9110-compatible strong entity-tag** (`ETag: "<revision_id>"`; quoted strong ETag syntax, never weak `W/` tags for conditional writes). A conversation transcript is never the authoritative record.
2. **HTTP Optimistic Concurrency (`If-Match` — RFC 9110):** Conditional draft updates require `If-Match` using RFC 9110 entity-tag syntax (`If-Match: "<etag>"` matching the current strong `ETag`), failing closed with **`412 Precondition Failed`** when the `If-Match` precondition fails, alongside `Idempotency-Key` on retries.
3. **Application-Level Stale Approval Protection (`409 STALE_REVISION`):** Consequential approval and publication commands must carry `expected_revision_id` and `expected_content_sha256`; if the canonical record changed after preview, the App rejects the request fail-closed with **`409 STALE_REVISION`** rather than publishing unreviewed state.
4. **Published-Only Public Reads & Isolated Preview:** Public read endpoints serve explicitly published revisions only (`404`/`410` for drafts or withdrawn items); private preview requires short-lived, revision-bound verification with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex, nofollow`.
