# WebbiOS Authentication, Authorization & Data Isolation Specification

> **STATUS: `v1.0.0 — OFFICIAL — EFFECTIVE` (`Sections 1–5`, Effective `05/12/2026`, preserved at `main` commit `c729d38e46c1383edaf7e5f6ad8ecc6dba0a8e7c`)**
> **DRAFT AMENDMENT NOTICE (`Section 6 — v1.1.0 DRAFT — NOT OFFICIAL`):** `Section 6` below specifies a proposed Foundation Contract amendment reconciling the mandatory Delegation JWT `epoch` claim, monotonic `revocation_epoch` invariants, key lifecycle/broker replay boundaries, and Core identity actor semantics (`sub` vs `authType`). `Section 6` is **`DRAFT — NOT OFFICIAL`**, does **not** automatically supersede `v1.0.0`, and requires explicit maintainer ratification before taking effect.
> Technical specification **`v1.0.0`** — officially effective Target Architecture specification. Defines target normative security, identity, authorization, and database isolation contracts for WebbiOS Core and Apps. Does not claim current codebase compliance.

---

## 1. Security Model Overview

WebbiOS enforces **Centralized Identity — Distributed Authorization** paired with **Strict Per-App Database Ownership**:
- **Core** is the single authority for user authentication, session lifecycle, API key verification, user active/revocation status, and coarse system-level grants.
- **Each App** enforces fine-grained domain and record-level authorization (e.g., team, branch, record ownership) using verified claims — **without** querying Core database tables directly.
- **Every stateful App** owns an isolated Cloudflare D1 database per instance; stateless Apps receive no database binding.

---

## 2. Fail-Closed Authentication Standards

1. **Mandatory Cryptographic Verification:**
   - All JWT and service token verification must be **fail-closed**: any signature failure, expired token, missing required claim, algorithm mismatch, or missing signing key binding must immediately return `401 Unauthorized`.
   - Hardcoded fallback secrets and unverified payload decoding are strictly forbidden in SDK and Worker runtimes.
2. **Dedicated Signing Keys & No Shared Secrets:**
   - Core signing secrets must never be transmitted to external Apps or uninstall hooks.
   - Service-to-service and gateway-to-App delegation uses short-lived tokens (target TTL ≤ 60–120 seconds) signed with asymmetric instance keys (e.g., Ed25519 / ES256 public key distribution) or isolated per-service credentials with defined rotation procedures.
3. **API Key Governance:**
   - API keys are stored only as cryptographic hashes (`SHA-256` or stronger), checked for `active` status and expiration, scoped to explicit least-privilege permissions, and revocable with bounded cache invalidation TTL.
4. **Bootstrap Isolation:**
   - Initial instance seeding and owner creation must be isolated from public runtime HTTP workers (executed via sealed CLI or one-time authenticated bootstrap tooling), never exposed as open unauthenticated runtime routes.

---

## 3. Centralized Identity & Distributed Authorization

### 3.1. Canonical Delegation JWT Claim Schema (Normative Across Core & Apps)

| Claim | Type | Required | Purpose & Actor/Subject Separation Rule | Verification Requirement at App Worker |
| :--- | :---: | :---: | :--- | :--- |
| `iss` | `string` | Yes | Core Instance Issuer URI / ID | Must match configured trusted Core issuer for this instance. |
| `aud` | `string` | Yes | Exact Target App Slug / Provisioned Hostname | Must match this App Worker's exact identity (prevents cross-App replay). |
| `inst` | `string` | Yes | WebbiOS Instance Identifier | Must match this Worker's bound instance ID (prevents cross-instance reuse). |
| `caller_service` | `string` | Yes | Exact Calling Service Identity (`"core-gateway"` or calling `<appSlug>`) | Always identifies the calling service; never overloaded into `sub`. |
| `auth_ctx` | `string` | Yes | Explicit Context Discriminator: `"user_delegated"` \| `"service_only"` \| `"anonymous_public"` | Eliminates actor/subject ambiguity; governs whether `sub` must be non-null or `null`. |
| `sub` | `string \| null` | Yes | Authenticated End-User ID (`string` **only** when `auth_ctx === "user_delegated"`; **`null`** when `"service_only"` or `"anonymous_public"`) | Fail closed if `auth_ctx === "user_delegated"` and `sub` is missing, or if `auth_ctx !== "user_delegated"` and `sub` is non-null. |
| `scope` | `string[]` | Yes | Explicit granted `<targetSlug>.*` permissions (minimal public scopes for `"anonymous_public"`) | Deny-by-default unless required permission is explicitly present. |
| `iat` / `exp` | `number` | Yes | Issued-at and short expiration window (target TTL `≤ 60s`; max configurable `≤ 120s`) | Reject expired or future-skewed tokens immediately. |
| `jti` | `string` | Yes | Unique Token ID (ULID/UUID) | Audit correlation and replay protection on state-changing requests. |

### 3.2. Authorization, Public API & Bounded Revocation Invariants
1. **Deny-by-Default:** Absence of an explicit grant results in `403 Forbidden`. Unverified role claims (such as trusting an unchecked `role: "owner"` string in an unverified payload) are prohibited.
2. **Public APIs Without User Identity:** Public endpoints (`/v1/public/apps/:slug/*`) still require a valid Core-signed service token with `auth_ctx: "anonymous_public"`, `sub: null`, `caller_service: "core-gateway"`, and minimal explicit public scopes. App Workers must fail closed on missing/invalid service tokens and **never fabricate or assume a user identity** for anonymous public calls.
3. **DB-Independent SDK Middleware:** `@webbios/sdk` authorization middleware must evaluate verified delegation token claims (`caller_service`, `auth_ctx`, `sub`, `scope`) and custom App policy hooks without issuing SQL against `wb_*` tables on `env.DB`.
4. **Menu Visibility ≠ Authorization:** Dashboard menu filtering is purely presentational; every backend route independently enforces server-side permission and record-scope checks.
5. **Realistic Disable & Revocation Enforcement (Bounded Window — No Unbacked "Instant" Claim):**
   - **Layer 1 — Core Gateway (Immediate for New Requests):** Disabling/uninstalling an App or revoking a user/API key immediately stops Core Gateway from routing new traffic or minting new delegation tokens (fail-closed against Core D1 / Local Registry).
   - **Layer 2 — In-Flight Already-Issued Stateless Tokens (Bounded Max Latency):** Stateless delegation tokens already minted remain cryptographically valid up to their short `exp` (**worst-case exposure bounded by token TTL, target ≤ 60s / max ≤ 120s**) unless a verified stateful revocation check is active.
   - **Emergency Revocation:** High-severity incidents (compromised App/key) enforce fail-closed rejection via signing key rotation (`kid`) or verified instance/App revocation epoch check.
   - **Mandatory Negative Tests:** Implementation must prove via automated negative tests that (a) disabled Apps and revoked users are blocked at Gateway, and (b) previously issued tokens are rejected by App Workers after TTL expiry or `kid`/epoch revocation.

---

## 4. Database Ownership & Isolation Architecture (Cloudflare D1)

### 4.1. As-Built vs Target Topology
- **As-Built:** Core and existing Apps bind to a single shared D1 database (`webbios_db`), relying on table name prefixes (`wb_*`, `crm_*`, `pm_*`, `wiki_*`). Table prefixes do **not** provide a security or blast-radius boundary.
- **Target (`DB-per-Stateful-App-per-Instance`):**
  - Core owns its dedicated D1 database (`wb_*` tables only).
  - Each stateful App receives its own dedicated D1 database binding per instance (e.g., `APP_DB`), mapped via the Local Resource Registry.
  - Stateless Apps declare no D1 resource and receive no DB binding.
  - **No Cross-DB Bindings:** An App Worker must never be bound to Core's D1 or another App's D1.

### 4.2. Migration Engine & Data Safety Rules
1. **Owner-Isolated Migrations:** Only Core runs Core schema migrations; each App owns and runs its own versioned migrations against its own D1. Core updates must never embed App-specific SQL.
2. **Immutable Ordered Migration Journal:** Every D1 maintains an ordered migration journal recording migration ID, `SHA-256` digest of SQL, execution timestamp, and outcome. Already-applied migrations are never mutated in place.
3. **Expand-Contract Pattern:** Schema upgrades must be backward-compatible across code rollout windows (add nullable columns/tables → backfill → switch code → drop deprecated structures only in a separately approved cleanup release).
4. **No Destructive Defaults:** Automated upgrades, disables, and uninstalls must **never** execute `DROP TABLE` or destructive data wipes.
5. **Profile-Aware Backup, RPO/RTO & Restore Testing:**
   - **Cloudflare D1 Time Travel varies by plan** (per official Cloudflare documentation retrieved `2026-12-04`): **Free = 7 days**, **Workers Paid = 30 days** — architectures must **not** assume uniform Time Travel retention across profiles.
   - Pre-migration backup combines Time Travel bookmarks with logical SQL/export snapshots stored in an isolated backup target.
   - Each production environment must define explicit **RPO/RTO objectives** and pass a **verified restore drill** (confirming data integrity and cross-DB reconciliation) before handling live production data.
   - **Code Rollback ≠ Database Restore:** Rolling back a Worker version restores application code while keeping schema-compatible data intact. D1 Time Travel restores a single database in place (discarding subsequent writes and not atomic across multiple D1 databases); cross-domain reconciliation is mandatory after any point-in-time DB restore.
6. **Data Retention & Purge Policy:**
   - `disable`: Blocks runtime traffic; retains all D1/R2/KV data.
   - `uninstall`: Removes active routes/menus/bindings; **retains all D1/R2 data** by default.
   - `purge`: Permanently deletes App data **only** under a separate explicit owner authorization and verified retention/compliance policy.

---

## 5. Private Media, PII & Observability Controls

1. **Public Assets vs Private Records:** Public marketing/catalog media (served via public CDN/R2) must be physically separated from private customer/operational records (stored in private R2 buckets/prefixes with no public bucket access).
2. **Safe Upload Pipeline:** Private uploads require server-side authentication, strict MIME + magic-byte validation, file size caps, image re-encoding / EXIF stripping where applicable, and short-lived signed download URLs gated by record-level authorization.
3. **Redacted Audit & Telemetry:** Structured logs must carry `X-Correlation-Id`, actor/service ID, action, and outcome while redacting tokens, secrets, passwords, and raw PII.
4. **No Public Caching of Sensitive Data:** Endpoints returning authenticated or personal data must set `Cache-Control: private, no-store`.

---

## 6. Proposed Foundation Contract Amendment — Delegation `epoch`, Monotonic Revocation & Actor Semantics (`v1.1.0 — DRAFT — NOT OFFICIAL`)

> **DRAFT STATUS — NOT OFFICIAL:** This section is a proposed amendment to `v1.0.0` (`Sections 1–5` above, preserved unchanged as the current `OFFICIAL — EFFECTIVE` baseline at `main` commit `c729d38e46c1383edaf7e5f6ad8ecc6dba0a8e7c`). It reconciles the normative Delegation JWT claim schema with Foundation runtime verification and documents fail-closed revocation and actor-separation invariants. **No automatic promotion:** ratification requires a separate explicit maintainer decision.

### 6.1. Canonical Delegation JWT Header & Mandatory `epoch` Claim (`wb-delegation+jwt` — `DRAFT`)

This amendment extends the Section 3.1 claim schema without altering the 9 baseline claims (`iss`, `aud`, `inst`, `caller_service`, `auth_ctx`, `sub`, `scope`, `iat`/`exp`, `jti`) by specifying explicit JOSE header invariants and elevating `epoch` to a mandatory claim:

| Element | Location | Type | Required | Normative Rule & Verification Requirement |
| :--- | :---: | :---: | :---: | :--- |
| `alg` | Header | `"ES256"` | Yes | Strictly ES256 (ECDSA P-256 + SHA-256). Any other algorithm (including `HS256` or `none`) must fail closed (`401`). |
| `typ` | Header | `"wb-delegation+jwt"` | Yes | Dedicated media type preventing cross-purpose token substitution with Broker assertions or Broker user proofs. |
| `kid` | Header | `string` | Yes | Non-empty Core signing key identifier matching an `active` or unexpired `verify_only` public JWK published by Core (`GET /v1/public/jwks`). |
| `epoch` | Payload | `integer >= 1` | Yes | Authoritative installation `revocation_epoch` read from Core Local Registry (`wb_local_installations.revocation_epoch`) at mint time. Missing, non-integer, or `< 1` values must fail closed (`401 INVALID_EPOCH`). |
| `iat` / `exp` | Payload | `number` | Yes | Bounded short TTL (Foundation default `45s`, hard maximum `60s`; tolerated clock skew `<= 5s`). |

#### Authoritative `minRevocationEpoch` Floor & SDK Middleware Invariants (`As-Built` vs `Target`)
1. Every App Worker using DB-independent delegation verification (`@webbios/sdk/server`) must configure a trusted `resolveMinRevocationEpoch` provider returning an integer `>= 1`.
2. Fail-closed verification semantics (`packages/sdk/src/middlewares/delegation.ts`):
   - Direct verifier (`verifyCoreDelegationJwt`) returns `401 REVOCATION_EPOCH_UNAVAILABLE` if passed an invalid `minRevocationEpoch`; the Hono middleware (`requireDelegatedAuth`) returns **`503 REVOCATION_EPOCH_UNAVAILABLE`** when `resolveMinRevocationEpoch(c)` throws or returns a non-integer / `< 1` value — never silently bypassing epoch checks.
   - If `claims.epoch < minRevocationEpoch`, verification fails closed (`401 STALE_EPOCH`).
   - Before downstream handoff, the middleware executes a fresh trusted-clock expiry/skew re-check (`503 CLOCK_UNAVAILABLE`, `401 TOKEN_EXPIRED`, `401 TOKEN_NOT_YET_VALID`).
   - Header and JWKS transport invariants: verifies `X-WebbiOS-Delegation` and rejects mismatched `X-WebbiOS-Instance` (`403 INSTANCE_HEADER_MISMATCH`), rejects JWT key-injection headers (`jku`, `jwk`, `x5u`, `x5c`) and private JWK parameter `d`, fetches only a configured trusted HTTPS JWKS URL with `redirect: "manual"`, bounded cache TTL (`1..30000ms`, default `30000ms`), timeout (`250..5000ms`, default `3000ms`), max response size (`32 KiB` default / `64 KiB` max), and unknown-`kid` single-flight refresh cooldown (`5000ms`). `requireDelegatedScopes` denies `anonymous_public` by default unless a route explicitly opts in.
3. **Honest Scope of Floor Check:** Comparing `claims.epoch` against `minRevocationEpoch` enforces the configured authoritative floor for that Worker and does **not** claim instantaneous cross-isolate push propagation; in-flight revocation remains bounded by short token TTL (`<= 60s`), `kid` revocation, and epoch floor updates.

### 6.2. Monotonic `revocation_epoch` Invariants (`OBS-02` — `DRAFT`)

1. `revocation_epoch` starts at `1` and must strictly increase (`next_epoch > current_epoch`) on every revocation, disable, reinstall, or emergency invalidation event.
2. Monotonicity must be enforced at **both** layers (`As-Built` in Core `apps/api/src/foundation/registry-repo.ts` and additive SQL migration `0017_foundation_registry.sql`; live Cloudflare D1 runtime enforcement remains pending isolated DEV runtime verification):
   - **Application layer:** Guarded CAS updates (`UPDATE ... WHERE revocation_epoch < ?` / exact expected epoch precondition).
   - **SQL/D1 layer:** Database triggers/constraints rejecting any `UPDATE` that decreases or resets `revocation_epoch` and rejecting destructive tombstone deletion that would allow stale epoch replay.

### 6.3. Key Lifecycle & Broker Client Assertion Replay Boundary (`OBS-03` — `DRAFT`)

1. **Core Signing Keys & Per-App Client Keys (`As-Built` in `key-lifecycle.ts` & migration `0018_keys_and_replay.sql`):** Core D1 stores strictly public ES256 JWKs only (`wb_signing_keys`, `wb_app_client_keys` — rejecting private scalar `d`). Key rotation uses bounded `verify_only` (`retire_after`) overlap published via authoritative D1 reads (`GET /v1/public/jwks`, zero isolate caching); Core cryptographically verifies that runtime private signing material matches the D1 active public key before minting delegation tokens.
2. **Broker Client Assertion (`wb-broker-assertion+jwt` — `X-WebbiOS-Broker-Assertion`):** Calls from an App to Core Broker (`/v1/broker/*`) must present a dedicated ES256 assertion verified against `wb_app_client_keys`:

   | Element | Location | Normative Value / Constraint (`As-Built` in `delegation-jwt.ts` & `broker-replay.ts`) |
   | :--- | :---: | :--- |
   | `alg` / `typ` / `kid` | Header | `alg: "ES256"`, `typ: "wb-broker-assertion+jwt"`, active/unexpired per-App `kid` (`401` on invalid/revoked). |
   | `iss` / `aud` / `inst` | Payload | Valid non-reserved caller App slug (`iss`), `aud: "wb-core-broker"`, bound Core instance ID (`inst`). |
   | `target` / `method` / `path_hash` | Payload | Exact broker destination (`"core"` or target App slug), explicit HTTP method (`GET\|HEAD\|POST\|PUT\|PATCH\|DELETE`), 64-hex SHA-256 of canonical pathname+query (`403` on mismatch). |
   | `body_sha256` | Payload | **Mandatory** 64-hex SHA-256 of raw request body for mutating methods (`POST\|PUT\|PATCH\|DELETE`); **forbidden (`403`)** on safe read methods (`GET\|HEAD`). |
   | `iat` / `exp` / `jti` | Payload | `TTL <= 30s`, `clock skew <= 5s`, unique `jti`. Core Broker enforces atomic single-use `jti` replay protection in `wb_broker_jti_replay` (`PRIMARY KEY (caller_service, jti)`) prior to any mutating side effect (`409` on replay). |

### 6.4. Core HTTP Identity Actor Semantics (`sub` vs `authType` — `DRAFT`)

1. Core HTTP authentication middleware (`apps/api/src/middlewares/auth.ts`) populates the verified actor context with a canonical `sub` identifier and explicit `authType` discriminator:
   - **Session JWT (`authType: "jwt"`):** `sub` is the authoritative `wb_users.id` verified against active `wb_users.status = 'active'` and non-revoked `wb_sessions`.
   - **API Key (`authType: "api_key"`):** `sub` is the verified `wb_api_keys.id` with explicit least-privilege `scopes`.
2. **Strict Separation Rule (`Target` & `As-Built`):**
   - Core database columns and foreign keys referencing `wb_users.id` (such as `wb_audit_logs.user_id`, `wb_chatbot_profiles.created_by`, and `wb_chatbot_sessions.user_id`) must only accept `actor.sub` when `actor.authType === "jwt"`. For `authType === "api_key"`, `userId` must remain `null`/`undefined` (recording non-secret `{ actorType: "api_key", actorSub }` metadata in audit logs where applicable) so API key IDs are never conflated with user IDs or cause foreign-key violations.
   - Rate limiting and telemetry keys must partition actor namespaces cleanly (`user_<sub_id>` for JWT users vs `api_key_<key_id>` for API keys, falling back to client IP only when unauthenticated).
   - **As-Built Alignment:** Enforced across `auth.ts`, `rbac.ts`, `media.ts`, `themes.ts`, `rate-limiter.ts`, `ai.ts`, and `chatbot/{bots,chat,knowledge}.ts`; self-service session endpoints (`routes/admin/auth.ts`, `menus.ts`, `notifications.ts`) query `wb_users.id = sub` directly and remain user-oriented routes.

### 6.5. Non-Promotion & Ratification Boundary

- `Sections 1–5` (`v1.0.0 — OFFICIAL — EFFECTIVE`) remain the sole effective normative specification until an explicit maintainer ratification approves promoting `Section 6` to `v1.1.0 — OFFICIAL — EFFECTIVE`.
- This `DRAFT` amendment does **not** alter runtime code outside explicitly approved work packages and does **not** claim production readiness.
