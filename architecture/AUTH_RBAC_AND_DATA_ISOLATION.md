# WebbiOS Authentication, Authorization & Data Isolation Specification

> **STATUS: `DRAFT — NOT EFFECTIVE`**
> Technical specification **DRAFT** under review. Defines target normative security, identity, authorization, and database isolation contracts for WebbiOS Core and Apps. Does not claim current codebase compliance.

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

### 3.1. Target Delegation Token Contract (Illustrative Claims)

| Claim | Purpose | Verification Requirement at App Worker |
| :--- | :--- | :--- |
| `iss` | Core Instance Issuer URI / ID | Must match configured trusted Core issuer for this instance. |
| `aud` | Exact Target App Slug / Hostname | Must match this App Worker's exact identity (prevents cross-App replay). |
| `inst` | WebbiOS Instance Identifier | Must match this Worker's bound instance ID (prevents cross-instance reuse). |
| `sub` | Authenticated User ID (or `null` for pure service call) | Validated against domain/record ownership policies. |
| `act` / `caller` | Calling Service Identity (`core-gateway` or caller App slug) | Distinguishes delegated user requests from inter-app service calls. |
| `scope` | Explicit space/array list of granted `<slug>.*` permissions | Deny-by-default unless required permission is explicitly present. |
| `exp` / `iat` | Short expiration window (≤ 60–120s) | Reject expired or future-skewed tokens immediately. |
| `jti` | Unique Token ID | Used for audit correlation and replay protection on sensitive mutations. |

### 3.2. Authorization Invariants
1. **Deny-by-Default:** Absence of an explicit grant results in `403 Forbidden`. Unverified role claims (such as trusting an unchecked `role: "owner"` string in an unverified payload) are prohibited.
2. **Active Identity & Revocation:** Core verifies `user.status === 'active'` and session/key revocation state before minting delegation tokens. A documented revocation freshness policy governs maximum token TTL and emergency revocation.
3. **DB-Independent SDK Middleware:** `@webbios/sdk` authorization middleware must evaluate verified delegation token scopes and custom App policy hooks without issuing SQL against `wb_*` tables on `env.DB`.
4. **Menu Visibility ≠ Authorization:** Dashboard menu filtering is purely presentational; every backend route independently enforces server-side permission and record-scope checks.
5. **Disabled App Enforcement:** When an App is disabled or uninstalled in the Local Registry, Core refuses to mint tokens or forward traffic to it, and the App endpoint rejects unauthorized direct calls.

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
5. **Backup & Restore Separation:**
   - Pre-migration backup (D1 Time Travel bookmark and/or logical export snapshot) is mandatory before executing schema changes.
   - **Code Rollback ≠ Database Restore:** Rolling back a Worker version restores application code while keeping schema-compatible data intact. Cloudflare D1 Time Travel restores a single database in place (discarding subsequent writes and not atomic across multiple D1 databases); cross-domain reconciliation is required after any point-in-time DB restore.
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
