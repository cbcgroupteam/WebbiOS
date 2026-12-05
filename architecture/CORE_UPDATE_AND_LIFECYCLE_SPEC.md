# WebbiOS Core Update & Ecosystem Lifecycle Specification

> **STATUS: `DRAFT — NOT EFFECTIVE`**
> Technical specification **DRAFT** under review. Defines target independent release lifecycles for Core, Apps, and Themes, plus safe Core update and rollback architecture.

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
   - Instance queries configured release channel (`dev` | `preview` | `stable`) or receives an operator-supplied Signed Core Release Descriptor.
   - Release channels are strictly isolated: `dev` or `preview` artifacts must never automatically replace `stable` releases.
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

## 3. App Lifecycle State Machine

```text
[Release Discovered]
        │  (Plan + Compatibility + Privilege Diff)
        ▼
    [planned] ──(Operator Approval)──► [approved]
                                            │  (Acquire Instance Lock)
                                            ▼
                                      [installing]
                                            │  (Deploy + Migrate + Register)
                                            ▼
                                       [verifying] ──(Readiness FAIL)──► [failed / recovery_required]
                                            │  (Readiness PASS — Atomic Pointer Switch)
                                            ▼
                                        [active] ◄─────────┐
                                         │    │            │ (Re-enable)
                              (Disable)  │    │ (Update:   │
                                         ▼    │  candidate │
                                     [disabled]  verify)   │
                                         │                 │
                                         └─────────────────┘
                                         │ (Uninstall — Data Retained)
                                         ▼
                                    [uninstalled] ──(Reinstall: Validate Retained Data)──► [verifying]
                                         │
                                         ▼ (Separate Explicit Owner Approval Only)
                                      [purged]
```

### Mandatory Lifecycle Invariants
- **`publish ≠ install`:** Publishing a release to a catalog never mutates any instance.
- **`install ≠ activate`:** An App becomes `active` only after passing declared readiness probes.
- **`disable`:** Immediately blocks Gateway routing, Frontend loading, and token issuance while preserving all data and configuration.
- **`uninstall`:** Removes active routes, menus, and runtime pointers while **retaining all D1/R2 data** by default.
- **`reinstall`:** Detects retained resources, validates schema/migration journal compatibility, and resumes safely without destructive reset.
- **`rollback`:** Reverts the active pointer to the prior verified App release version while preserving compatible data (never auto-downgrading schemas destructively).
- **`purge`:** Permanently deletes retained data only under a separate explicit owner authorization.
- **`revocation`:** Compromised releases are revoked via an explicit incident policy (blocking new installs and alerting operators for controlled disable/upgrade — never silently deleting instance data).

---

## 4. Theme Lifecycle & Conditional Legacy Retirement

1. **Minimal Theme Manager:** Core tracks Theme inventory (slug, framework, version, mapped domain, deployment reference, operational status) without embedding a visual page builder or returning mock success responses.
2. **Independent Theme Deployment:** Themes deploy independently (e.g., Cloudflare Pages) and consume versioned Core/App APIs.
3. **Conditional Retirement of Legacy Storefront Components:** `apps/storefront-engine`, `packages/storefront-ui`, `/v1/storefront/config`, and legacy Dashboard Theme Builder routes remain untouched until:
   - All dependent websites are inventoried and verified;
   - Active websites are migrated to independent frontends preserving content, URLs, SEO, assets, and rollback capability;
   - Removal is explicitly approved and verified.
