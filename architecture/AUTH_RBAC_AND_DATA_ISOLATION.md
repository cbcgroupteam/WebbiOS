# WebbiOS Authentication, Authorization & Data Isolation Specification

> **STATUS: `v1.0.0 — PENDING ACTIVATION GATE (5/5 REPO ACTIVATION MERGES)`**
> Technical specification **`v1.0.0`** (staged baseline merged; effective only after all **5/5** repository activation PR merges and final manifest verification). Defines target normative security, identity, authorization, and database isolation contracts for WebbiOS Core and Apps. Does not claim current codebase compliance.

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
