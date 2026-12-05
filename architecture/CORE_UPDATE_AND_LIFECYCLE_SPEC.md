# WebbiOS Core Update & Ecosystem Lifecycle Specification

> **STATUS: `v1.0.0 — PENDING ACTIVATION GATE (5/5 REPO ACTIVATION MERGES)`**
> Technical specification **`v1.0.0`** (staged baseline merged; effective only after all **5/5** repository activation PR merges and final manifest verification). Defines target independent release lifecycles for Core, Apps, and Themes, plus safe Core update and rollback architecture; does not claim current codebase compliance.

---

## 1. Independent Release Lifecycles

A foundational goal of WebbiOS is decoupling the release cadences of its four layers:

| Layer | Release Artifact | Lifecycle Independence Rule |
| :--- | :--- | :--- |
| **Core Kernel** (`@webbios/api`, `@webbios/dashboard`, `@webbios/sdk`, `@webbios/ui`) | Signed Immutable Core Release Descriptor (`vX.Y.Z`) | Updating Core validates compatibility against installed Apps but **never implicitly upgrades, redeploys, or migrates any App or Theme**. |
| **Apps** | Signed Immutable App Release Descriptor (`<slug>@vX.Y.Z`) | Installing, updating, disabling, uninstalling, or rolling back an App **never rebuilds or redeploys Core**. |
| **Themes** | Theme Descriptor + Independent Frontend Deployment (e.g., Cloudflare Pages) | Updating a Theme deploys independently and interacts with Core/Apps solely via versioned APIs. |
| **Control Plane** (Optional) | Release Catalog & Distribution Service | Operates out-of-band; Control Plane unavailability blocks only new release discovery/distribution, never active instance business traffic. |

---

## 2. Core Update Architecture (`Target`)

### 2.1. As-Built Gaps
- Current update flows couple Core API updates with external CI webhook triggers, embed App-specific schema SQL inside Core migration handlers, implicitly provision auxiliary resources (such as vector indexes), lack signed release digests, and rely on frontend fallback version strings rather than authoritative runtime metadata.

### 2.2. Target Core Update Pipeline (7 Stages)
1. **Release Discovery (Read-Only):**
   - Instance queries a signed **Channel Promotion Record (Layer 2B)** (`dev` | `preview` | `stable`) which resolves to an **Immutable Release Descriptor (Layer 2A)** without rebuilding artifacts during promotion.
   - Release channels are strictly isolated: `dev` or `preview` promotion records must never automatically replace `stable` releases.
2. **Authoritative Local Version Observation:**
   - Core reports its observed deployed component versions (`apiVersion`, `dashboardVersion`, `schemaVersion`, `sdkCompatVersion`) from runtime build metadata and Core D1 — never relying on hardcoded frontend fallback constants.
3. **Compatibility & Resource Preflight:**
   - Verifies Core release signature and `SHA-256` digests for API bundle, Dashboard bundle, and Core-only SQL migrations.
   - Checks every currently `installed` / `active` App's `compatibility.core` range against the target Core version; blocks upgrade if any active App is incompatible unless an approved upgrade plan resolves it.
   - Computes any Cloudflare resource/binding diff (no silent implicit provisioning).
   - Verifies backup/Time Travel readiness for Core D1.
4. **Explicit Owner Approval:**
   - Operator/Owner approves the exact immutable upgrade plan (target release digest, compatibility report, resource diff, migration list).
5. **Backup & Operator-Approved Execution:**
   - Takes pre-upgrade Core D1 snapshot/bookmark.
   - Executes deployment through an **Operator-Approved Deployment Adapter** (no unverified automatic production CI/CD).
   - Runs **Core-owned migrations only** (`wb_*` tables) using expand-contract SQL.
6. **Readiness & Regression Verification:**
   - Probes Core API health/readiness, auth fail-closed checks, Local Registry integrity, Dashboard asset availability, and active App gateway reachability before marking the update `succeeded`.
7. **Failure Handling & Rollback:**
   - Partial failure transitions the operation journal to `recovery_required` (never falsely reporting success).
   - Code rollback switches Worker/Pages back to the prior verified release version independently of D1 restore; Core D1 point-in-time restore is executed only under an explicit recovery procedure with cross-domain verification.

---

## 3. Three Independent Lifecycle State Machines

WebbiOS strictly separates **Release**, **Installation**, and **Operation/Job** lifecycles into three independent state machines so transitions, guards, and drift reconciliation remain unambiguous:

### 3.1. Release State Machine (Control Plane / Catalog)
`published_immutable ──(Channel Promotion Approval)──► promoted(dev | preview | stable) ──► deprecated | revoked`
- **Guards:** Atomic unique `(artifactType, slug, version)` creation; immutable `SHA-256` digests in Layer 2A; channel promotion updates only Layer 2B pointing to the exact same digest (no rebuild on promote); revocation blocks new installs and flags affected instances without silently wiping data.

### 3.2. Installation State Machine (Per-Instance Local Registry)
`not_installed ──(Install+Verify)──► installed_inactive ──(Activate)──► active ◄──► disabled ──(Uninstall: Retain Data)──► uninstalled ──(Separate Purge Approval Only)──► purged`
- **Reconciliation Overlay:** Tracks `desired_release_digest` vs `observed_release_digest` and flags `drift` / `recovery_required` when runtime state diverges.
- **Guards:** Dependency DAG + Core/SDK compatibility on install/update; readiness probe PASS before `active`; reverse-dependency check on `disable`/`uninstall`; `reinstall` from `uninstalled` validates retained D1/R2 resources before transitioning to `active`.

### 3.3. Operation / Job State Machine (Per-Instance Operation Journal)
`planned ──(Operator Approval)──► approved ──(Acquire Instance Lock + Drift Check)──► locked_executing ──► verifying ──► succeeded | failed | compensated | recovery_required`
- **Guards:** Immutable plan bound to pre-plan state checksum; per-instance mutex lock; idempotent step journal; failure never flips `active` pointer; reconciliation inspects journal before retrying or compensating.

### Mandatory Lifecycle, Anti-Downgrade & Revocation Invariants
- **`publish ≠ install`:** Publishing a release to a catalog never mutates any instance.
- **`install ≠ activate`:** An App becomes `active` only after passing declared readiness probes.
- **`disable`:** Core Gateway immediately blocks new routing and stops minting new tokens; already-issued stateless delegation tokens expire within their bounded short TTL (`≤ 60–120s`) or fail closed on emergency `kid`/epoch revocation. All data and configuration are retained.
- **`uninstall`:** Removes active routes, menus, and runtime pointers while **retaining all D1/R2 data** by default.
- **`reinstall`:** Detects retained resources, validates schema/migration journal compatibility, and resumes safely without destructive reset.
- **Anti-Downgrade vs Approved Rollback:** Unapproved or automatic version downgrades are **blocked fail-closed by default**. An **explicitly owner/operator-approved Rollback** is permitted only via a dedicated signed Rollback Plan that verifies: (1) target prior version is not `revoked`, (2) Core/SDK/dependency compatibility holds, (3) schema backward-compatibility (expand-contract) preserves all data written by the newer version without destructive schema downgrade, and (4) full audit logging is recorded.
- **`purge`:** Permanently deletes retained data only under a separate explicit owner authorization.
- **`revocation`:** Compromised releases are revoked via an explicit incident policy (blocking new installs and alerting operators for controlled disable/upgrade — never silently deleting instance data).

---

## 4. Theme Lifecycle & Conditional Legacy Retirement

1. **Minimal Theme Manager:** Core tracks Theme inventory (slug, framework, version, mapped domain, deployment reference, operational status) without embedding a visual page builder or returning mock success responses.
2. **Independent Theme Deployment:** Themes deploy independently (e.g., Cloudflare Pages) and consume versioned Core/App APIs.
3. **Separation of Hosting Continuity vs Legacy Source Retirement:**
   - **Website Hosting Preservation / Migration:** Any active website currently relying on legacy storefront components must retain full content, URLs, SEO, assets, and DNS rollback continuity; migrating hosting requires explicit approval and continuity verification.
   - **Legacy Source Code Retirement (Separate Later Phase):** Removing `apps/storefront-engine`, `packages/storefront-ui`, `/v1/storefront/config`, and legacy Dashboard Theme Builder routes from the repository occurs only in a dedicated later retirement phase after a complete dependency audit, verified non-use / migrated hosting acceptance, and explicit maintainer deletion approval.
