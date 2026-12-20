# WebbiOS Core Update & Ecosystem Lifecycle Specification

> **STATUS: `v1.2.1 — OFFICIAL — EFFECTIVE UPON COMPLETED MAINTAINER INTEGRATION & VERIFICATION`** *(Supersedes `v1.2.0 — OFFICIAL — EFFECTIVE` upon completed maintainer integration & verification; reconciles §2.1 As-Built summary with §2.3 implemented Dedicated Executor & signed OAuth lifecycle, and records the target three-channel Open Distribution trust direction without altering existing ES256/R2 invariants.)*
> Defines independent release lifecycles, Version Integrity (`SemVer 2.0.0`), rapid delivery safeguards, dedicated per-instance Executor boundaries, and safe Core update/rollback architecture; does not claim public production readiness for deferred or planned capabilities.

---

## 1. Independent Release Lifecycles

A foundational goal of WebbiOS is decoupling the release cadences of its four layers:

| Layer | Release Artifact | Lifecycle Independence Rule |
| :--- | :--- | :--- |
| **Core Kernel** (`@webbios/api`, `@webbios/dashboard`, `@webbios/sdk`, `@webbios/ui`) | Signed Immutable Core Release Descriptor (`vX.Y.Z`) | Updating Core validates compatibility against installed Apps but **never implicitly upgrades, redeploys, or migrates any App or Theme**. |
| **Apps** | Signed Immutable App Release Descriptor (`<slug>@vX.Y.Z`) | Installing, updating, disabling, uninstalling, or rolling back an App **never rebuilds or redeploys Core**. |
| **Themes** | Theme Descriptor + Independent Frontend Deployment (e.g., Cloudflare Pages) | Updating a Theme deploys independently and interacts with Core/Apps solely via versioned APIs. |
| **Control Plane** (Optional) | Release Catalog & Distribution Service | Operates out-of-band; Control Plane unavailability blocks only new release discovery/distribution, never active instance business traffic. |

### 1.1. Version Integrity Standard (`SemVer 2.0.0` — Target Spec, Tooling Not Yet Implemented)
Applies uniformly to Core, every App, every Theme, and any independently released package:
1. **SemVer 2.0.0 Rules:**
   - **`PATCH`:** Backward-compatible bug fixes.
   - **`MINOR`:** Backward-compatible additions; resets `PATCH = 0`.
   - **`MAJOR`:** Breaking contract changes; resets `MINOR = 0, PATCH = 0` and requires explicit maintainer approval.
   - **Prohibitions:** No arbitrary or per-commit version bumps; no reuse or overwrite of already-published releases.
2. **Single Source of Truth (SSOT) & Metadata Sync:** Each artifact maintains one authoritative version in its Layer 1 source manifest; package metadata (`package.json`, etc.) synchronizes from that SSOT where applicable *(specification only; no tooling changes are implemented in this revision)*.
3. **Changelog & Release Notes:** Maintain `CHANGELOG.md` following **Keep a Changelog** (`Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security` — include only non-empty sections); release notes are generated from the changelog.
4. **End-to-End Artifact Traceability:** `commit` ↔ `Git tag` (maintainer-approved) ↔ `build metadata` ↔ `SHA-256 digest` ↔ `Signed Release Descriptor` (Layer 2A) ↔ `Control Plane Registry` ↔ `observed installed version` must align for the exact same artifact.
5. **Three Distinct Version States:** **Development** (source), **Published** (latest registry release), and **Installed** (observed runtime) may legitimately differ — **never display fabricated/hardcoded fallback versions**. Fail closed on mismatch or duplicate publish; keep artifacts immutable and promote channels without rebuilding.
6. **Version Skip Rule:** Skipping intermediate versions during an update is permitted **only** when declared `compatibility` ranges and ordered `migrations` allow it. Audit existing publish and update flows before considering rewrites.

### 1.2. Rapid First-Party App/Theme Iteration & Automated Safety
- **Rapid Delivery Loop:** First-party Apps and Themes follow a lightweight iteration cycle: `build/package → publish to Control Plane → install/update via Manager → maintainer trial → fix and publish next version`.
- **Risk-Proportional Safeguards:** A dedicated separate staging environment is **not** mandatory by default for low-risk changes (especially on instances without live customer data) when protected by **Automated Safety** — automated essential checks (build, manifest validation, compatibility, integrity digests, permission diff, migration checks), readiness/smoke probes, compatible rollback, and non-destructive data retention/recovery.
- **High-Risk & Live-Data Isolation:** Changes touching live customer data, security, schema/data contracts, Core kernel, or breaking contracts require proportional isolated testing prior to rollout. Publishing, tagging, releasing, deploying, and migrating require explicit maintainer release approval bound to an exact immutable release candidate/version/action plan (with pre/post verification); `publish ≠ install` and no automatic promotion to `stable`.

---

## 2. Core Update Architecture (`Target`)

### 2.1. Reconciled As-Built Status & Remaining Gaps
- **Implemented (`As-Built Foundation`, Private Pilot Verified):** Dedicated per-instance customer-hosted Executor (§2.3), asymmetric `v3` (`ECDH-ES+A256GCM`) OAuth bootstrap transfer, ES256 signed Deployment Manifests (`credentialAuthPolicy`), immutable Layer 2A/2B signed release descriptors, Free Domain (`workers-dev-account-bound`) and Custom Domain (`https-custom-domain`) parity, Unified App Store, and Dynamic App Navigation.
- **Remaining Gaps & Deferred Scope (`Target` / `Deferred`):** Public self-service onboarding activation remains deferred (`NOT WAIVED`); `stable` channel promotion & automated rollback drills remain gated; multi-source open distribution (external/private registries and direct signed package installation alongside the voluntary Official Marketplace, governed by customer-trusted publisher keys, namespace identity, and revocation — zero unsigned bypasses) and portable Node.js deployment adapters remain **`Target / Planned`**.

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

### 2.3. Per-Instance Dedicated Executor, Asymmetric Bootstrap & Dynamic App Policy (`v1.2`)
1. **Customer-Hosted Dedicated Executor Boundary:** Each WebbiOS instance runs its own dedicated Executor, durable execution ledger (`wb_exec_app_resources`, `wb_exec_app_keys`), and encrypted OAuth Connection Vault inside the instance owner's Cloudflare account. WebbiOS Core never stores raw Cloudflare OAuth refresh tokens or API tokens; Core communicates with its dedicated Executor exclusively over authenticated, instance-scoped contracts (`EXECUTOR_DISPATCH_TOKEN` and disjoint ES256 JWKS).
2. **Per-Executor Authenticated Asymmetric OAuth Bootstrap Transfer (`v3` `ECDH-ES+A256GCM`):** Fresh installation and authenticated existing-instance OAuth adoption encrypt transfer envelopes exclusively to the target Executor's unique P-256 public key (`CF_OAUTH_BOOTSTRAP_ECDH_PUBLIC_KEY_JWK`), derived with `ECDH-ES` ephemeral keys + `A256GCM` bound to `(instanceId, cfAccountId, transferJti, expiresAt)` AAD. No shared upstream symmetric KEK is ever distributed to customer Executors, preserving strict cross-tenant cryptographic isolation. Every `/v1/oauth/bootstrap` request must present authenticated sender authorization (a short-lived ES256 onboarding sender assertion bound to `(iss, aud, cf_account_id, mode, session_id, envelope_jti, envelope_sha256, recipient_thumbprint, granted_scopes)` verified against the Executor's pinned public sender JWKS, or a scoped caller bearer), passes live read-only Cloudflare account and Workers/D1/Pages capability verification before Vault write, and enforces insert-only semantics (`409 OAUTH_VAULT_ALREADY_EXISTS`) so bootstrap can never silently overwrite an existing `connected`, `revoked`, or `reconnect_required` Vault.
3. **Signed Deployment Manifest OAuth Credential Policy (`credentialAuthPolicy`):**
   - Deployment Manifests (`wb-deployment-manifest+jwt`) support an ES256-signed `credentialAuthPolicy` section (`mode: "cloudflare_oauth_vault"`, `accountId`, optional `zoneId` for custom-domain instances, least-privilege `requiredScopes`, `policyVersion`) cryptographically bound to `instanceId`, `opId`, `planHash`, `targetSlug`, `targetVersion`, and `bundleSha256`.
   - **Strict Mutual Exclusion:** A signed Deployment Manifest declares either `credentialAuthPolicy` (persistent OAuth Vault mode) or legacy bounded static token attestation — never both.
   - **Fail-Closed Revocation:** When an instance's OAuth connection is `revoked`, `reconnect_required`, or otherwise inactive, lifecycle dispatch, workflow execution, and readiness reconciliation fail closed and never silently fall back to static credentials.
   - **Browser OAuth CSRF Protection:** Admin-initiated Cloudflare OAuth flows bind state to the authenticated human session (`sub`, `sid`, client nonce) without relying on fragile cross-site third-party cookies across custom-domain or free-domain deployments.
4. **Dynamic App Extensibility, Stage 2/3 Mutation Ordering, App Key Lifecycle & Free-Domain Parity:**
   - Core provisioning policy (`APP_PROVISIONING_POLICY_JSON` v2.0.0, `dynamic_instance_namespace`) and Executor resource/key ledgers enable any newly published, signed, compatible App to be discovered, provisioned, and upgraded without Core or Executor redeployment or pre-registered per-App D1 lists.
   - The dedicated Executor generates and persists per-App P-256 client keypairs (`APP_CLIENT_KEY_ID`, `APP_CLIENT_PRIVATE_KEY_JWK` deployed solely as `secret_text`), registers only the public key with Core Gateway during activation/reconciliation, and provisions either custom-domain routes (`https-custom-domain`) or account-scoped `workers.dev` transport (`workers-dev-account-bound`, `previews_enabled = false`) seamlessly. Note: cross-app `ALLOWED_BROKER_CALLERS` bindings remain declarative per-app policy inputs and do not require hardcoded Core app registries.
   - Dynamic App D1 creation executes strictly in Stage 3 AFTER preflight signature verification, read-only ownership reconciliation (failing closed on unowned colliding D1 names), static SQL migration preflight, and atomic Stage 2 budget reservation; free-domain `workers.dev` edge propagation waiting executes strictly once AFTER Worker upload and subdomain activation.
   - Atomic provisioning steps (`5a..5e`) verify key parity before deployment, keep propagation polling cleanly separated from mutating `step.do()` boundaries, and record canonical Core fresh-install migrations (`owner_slug = 'webbios-core'`).
5. **Unified Public API Hostname & Core Availability Independence:**
   - A deployment may expose standalone public onboarding or ecosystem control-plane paths (for example `/v1/onboarding/*`) on a unified public API hostname alongside Core API routes using edge path-scoped Worker dispatch. Core mounts zero overlapping routes under those prefixes, onboarding CSRF cookies remain host-only and strictly path-scoped to `/v1/onboarding`, and onboarding/provisioning/recovery services operate independently without runtime dependency on Core availability.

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

## 4. Theme Lifecycle, Website-First Cleanup & Legacy Retirement

1. **Minimal Theme Manager:** Core tracks Theme inventory (slug, framework, version, mapped domain, deployment reference, operational status) without embedding a visual page builder or returning mock success responses.
2. **Independent Theme Deployment:** Themes deploy independently (framework selected after survey rather than upfront lock-in) and consume versioned Core/App APIs through the instance's Single API Entry Point.
3. **Separation of Website Independence, Source Cleanup & Legacy Infrastructure Retirement:**
   - **Website Independence First (`Design Freeze — Content Evolution — Architecture Migration`):** Active websites relying on legacy storefront components must be migrated to independent frontends preserving visual design, layout, branding, responsiveness, interactions, and URLs (no unsolicited redesign), while allowing reviewed content evolution to align copy, navigation, pricing, and SEO metadata with the current architecture rather than freezing obsolete claims.
   - **Conditional Source Cleanup:** Removing `apps/storefront-engine`, `packages/storefront-ui`, `/v1/storefront/config`, legacy Dashboard Theme Builder routes, and redundant code/dependencies occurs **only after** a complete dependency audit, verified independent website acceptance, preservation of required capabilities, and explicit maintainer cleanup approval.
   - **Separate Infrastructure & Data Retirement:** Source code cleanup is strictly distinct from retiring legacy runtime infrastructure or stored data/backups, which remains a separate later decision with zero implicit purge.
