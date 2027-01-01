# Changelog

All notable changes to **WebbiOS Core** (`cbcgroupteam/WebbiOS`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and WebbiOS packages follow [Semantic Versioning 2.0.0](https://semver.org/) with an **RC-first** (`-rc.N`) release preparation model.

---

## [1.1.0-rc.22] — 2027-01-01 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Streamlined Sidebar Navigation & Home Naming:** Replaces the `More` menu with direct sidebar entries in a unified order (`Home`, `New Chat`, `App Store`, `Media Library`), renames user-visible "Timeline" labels to **Home** / **Trang chủ**, keeps **Your team** scoped to staff members only (hidden when empty or for non-owner roles), and aligns the sidebar scrollbar flush against the right edge without shifting entry positions.
- **App Store Direct Launch & Action Matrix:** Updates App Store cards so active installed Apps with an accessible screen open directly via **Open app** / **Vào ứng dụng** (paired with **Update** / **Cập nhật** when an update is available, omitting the redundant update badge), adds **AI settings** / **Cài đặt AI** for the Workspace AI provider App for owners, keeps **Details** in the card menu, and refreshes accessible menus automatically after lifecycle changes.
- **Website Themes in Settings & Improved Global Search:** Adds **Website themes** / **Giao diện website** directly after **Domains** in Settings navigation and search (permission `apps:view`), and updates global search (`Ctrl+K` / mobile drawer) to list accessible Apps by their workspace display name under the **Apps** / **Ứng dụng** group while still matching menu labels (case- and accent-insensitive).
- **Unified Full-Page App Frame:** Removes the redundant Core top sub-menu bar above `/apps/<slug>/*` screens and introduces a single centred `1120px` frame (`--ws-app-frame-width`) with stable scrollbar gutter for full App pages (including loading, error, and new-version states) while keeping the side-by-side chat App pane and mobile padding unchanged.
- **Database Migrations & API:** Dashboard-only release; no Core API runtime changes, database migrations, or manifest contract changes.

---

## [1.1.0-rc.21] — 2027-01-01 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Chat Model Menu (`WorkspaceComposer.tsx`, shared by `/workspace` and `/`):** Limits menu height to free viewport space (`>= 12px` edge margin, auto up/down direction, live resize handling, scrollable list with pinned Default entry and Add button), displays model descriptions and shared `formatModelPrice` pricing, renames the first entry to `Mặc định ({{model}})` / `Default ({{model}})`, scrolls to and focuses the chosen model on open, fixes mobile typing layout oscillation, and stays backward-compatible with older AI Services releases.
- **Pictures in the Chat & SVG Preview:** Adds `Tạo ảnh` / `Create image` to the `+` menu and deterministic Unicode VI/EN request detection, editable prompt drafting dialog with binding provider/model/price and free fallback option, CSP-safe `data:` image rendering with 30-day retention & truthful ledger cost, Timeline-to-`/c/:id` navigation, and isolated `data:image/svg+xml` `<img>` preview (`<= 200 KB`) with ratio-preserving PNG download and code toggle.
- **App Manifest Descriptions, Permissions & AI Capability Filtering:** Updates `wb_permissions` names/descriptions/translations in place on App install/update while preserving `id`, `slug`, and all existing grants; hides undeclared and `system` permissions from new-grant lists without deleting or revoking them; localizes permission names/descriptions and owner-only notices on Roles, Users, and API Keys screens; adds localized `summary`, fail-closed `aiBlocked`, and `ownerOnly` filtering to `GET /v1/admin/workspace/capabilities`.
- **Timeline Polish:** Adds dates beside non-today draft timestamps, greets by Vietnamese given name (last word) while keeping English first name, and uses shared initials for avatars across all Timeline sections.
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged.

---

## [1.1.0-rc.20] — 2027-01-01 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Timeline Home Page (`/`):** Makes the Timeline the default landing page for signed-in users, grouping work across Core and installed Apps into **Needs you**, **In progress**, and **Done** with in-place actions, request-changes notes, undo/reverse toasts, per-source error isolation, and cursor-based older-day loading up to 90 days.
- **Inline AI Chat Bar on Timeline:** Places the shared AI composer at the bottom of the Timeline so users can pick a model and start a fresh inline conversation without leaving `/`, while keeping `/workspace` available in full.
- **Core Timeline & People Endpoints:** Adds `GET /v1/admin/timeline` (bounded audit timeline with `since`, `before`, `limit`, and `truncated`) and `GET /v1/admin/timeline/people` (staff display names and avatars, with zero email exposure) plus optional signed manifest `workspace.activityFeed` capability validation.
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged (migration `0020` stays in the incremental upgrade set so upgrades from `1.1.0-rc.17` continue to work).

### Verification
- Verified full monorepo `pnpm typecheck`, `pnpm build`, and `pnpm test`, plus real-package upgrade and browser end-to-end verification.

---

## [1.1.0-rc.19] — 2027-01-01 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Redesigned Settings > AI & AI Usage:** Replaces the legacy Settings > AI layout with a streamlined 4-section main screen (Providers, Active AI for chat/writing and image generation with Try dialog, This month's spend with limit dialog, and Advanced sub-page) plus a dedicated Settings > AI usage screen.
- **4-Provider Guided Setup & Anti-Autofill Protection:** Supports Claude, Google Gemini, OpenAI, and OpenRouter dynamically from AI Services' `providerCatalog`, with client-side key prefix pre-checking before any network call, anti-autofill key inputs, key verification before save/replace, and safe pause/remove/untick dependency notices.
- **Server-Managed Read-Only Model Pricing:** Displays each model's full server-managed price on its own line directly under the model name (with zero price input fields anywhere in Settings > AI), hides unpriced models with an update notice, and shows read-only pricing in Advanced.
- **AI Services Requirement & Compatibility:** Requires **AI Services `0.1.0-rc.7`** (or newer); shows a clear update prompt when paired with older AI Services versions.
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged.

### Verification
- Verified `@webbios/api` typecheck, build, and tests, plus `@webbios/dashboard` typecheck, lint on modified files, build, and tests.

---

## [1.1.0-rc.18] — 2026-12-31 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Public Address Setup for Apps Inside WebbiOS:** Apps can declare an optional public address (`publicAddress`) in their manifest with a suggested label and plain Vietnamese/English purpose. Site owners confirm and set up the address directly inside a Core confirmation screen without opening Cloudflare.
- **Additive Database Schema (`0020_app_public_addresses.sql`):** Adds `wb_app_public_addresses` (one public address per App, unique hostname across all Apps) and nullable `operation_subtype` on `wb_operation_journal` so the existing single-operation-per-site lock covers Core updates, App updates, and public address setups together.
- **Separate HTTPS Reachability Check & Recovery:** Separates DNS/certificate preparation (`being_prepared`) from active operation errors, probes reachability over HTTPS without following redirects or reading response bodies, surfaces clear recovery actions (check again, close, start again), and checks Executor compatibility (`0.2.0-rc.6`) before starting.
- **Optional Host Bridge Extension (`MfeHostBridgeV1`):** Adds backwards-compatible `getAppPublicAddressStatus?()` and `openAppPublicAddressSetup?()` so older Apps continue working unchanged and newer Apps can open the Core confirmation flow.

### Verification
- Verified `@webbios/api` typecheck, build, and tests, plus `@webbios/dashboard` typecheck, build, and tests.

---

## [1.1.0-rc.17] — 2026-12-31 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **AI Providers with Owner's Own Keys:** Manage Google Gemini and Anthropic Claude provider connections directly in Settings > AI using the site owner's own API keys.
- **Model per Purpose with Trial:** Assign a specific AI model to each purpose and test the selected model before saving.
- **Spending Limits and Usage:** Configure AI spending limits and inspect usage totals directly from Settings > AI.
- **New Model Menu in Chat:** Switch between configured AI models directly from the new model menu in the AI Workspace chat.
- **AI Services Requirement:** These AI management and chat model features require **AI Services `0.1.0-rc.5`** (or newer).
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged.

### Verification
- Verified `@webbios/api` typecheck, lint, build, and tests, plus `@webbios/dashboard` build and tests.

---

## [1.1.0-rc.16] — 2026-12-31 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Per-Target Recovery Isolation:** A failed App update no longer blocks WebbiOS Core updates or other Apps while keeping the affected App isolated until recovered.
- **Return to Previous Version (Prepared, Not Switched On for This Release):** Prepared Core receipt handling (`RETURNED_TO_PREVIOUS`), owner-initiated return planning and claim validation, live eligibility checks, and unavailable-reason guidance on the recovery panel; this release does not switch on return-to-previous-version (`rollbackCompatibleFrom` is not declared for `1.1.0-rc.16`).
- **Article Box Under the AI Answer:** Displays a compact article box under the AI Workspace answer showing the article title, status, updated time, and a button to open it.
- **Media Storage Status Notice:** Media Library reads storage configuration directly from the server when opened, displays a clear notice when image storage is not set up, and hides upload actions until storage is enabled.
- **Localized Default Role Labels:** Default sidebar role labels (Owner, Administrator, Editor, Staff, Viewer) are translated in Vietnamese and English while preserving custom role names written by the owner.
- **Minified Dashboard Bundle:** Enabled production minification in the Dashboard build to reduce transfer size.
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged.

### Verification
- Verified `@webbios/api` typecheck, lint, build, and tests, plus `@webbios/dashboard` build and tests.

---

## [1.1.0-rc.15] — 2026-12-30 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Blank-Page Prevention After Updates:** Added a blocking startup check, a missing-asset fallback, and post-update interface file verification so the admin interface stays readable and reloads safely once new files are ready.
- **Faster, Clearer Recovery Reload:** The recovery screen now verifies the target interface version directly, shows when the update has finished and the new interface is being prepared, and aborts stalled asset checks within their time limit.
- **Improved AI Workspace Chat & App Handoff:** Tables in AI replies scroll horizontally without breaking the layout, unsafe links are blocked, and saved items opened from chat show a localized card with direct navigation back to the App.
- **Dynamic Dashboard Build Label:** Reads the build label from package metadata instead of a static fallback.
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged.

### Verification
- Verified `@webbios/api` and `@webbios/dashboard` typechecks, builds, and unit/browser test suites.

---

## [1.1.0-rc.14] — 2026-12-28 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Refreshed Admin Screens:** Updated Users, Roles & Permissions (combined), API Keys, Audit Log, Domains, Cloudflare Connection in Settings, Media Library, and Website Themes to match the unified admin design in light and dark modes across desktop and mobile viewports.
- **Typography & Compact Controls:** Self-hosted Hanken Grotesk Variable font (Latin and Vietnamese subsets) with unified icon stroke styling and compact desktop controls while keeping comfortable touch hit areas on mobile devices.
- **Stricter Account & Permission Checks:** Enforced stricter permission checks across user, role, permission, and API key management, protected against accidental Owner removal or role deletion while in use, improved Vietnamese name search, and ensured API key actions and settings changes are recorded in the audit log.
- **Safer Update Recovery & Daily Limit Handling:** Automatically closes interrupted updater preparation locks and displays clearer status when the update system is still being checked or when the daily update limit is reached (with reset time in the instance time zone).
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged.

### Verification
- Verified `@webbios/sdk`, `@webbios/api`, and `@webbios/dashboard` typechecks, builds, and unit/integration test suites.

---

## [1.1.0-rc.13] — 2026-12-27 (Release Candidate Preparation — Preview Channel)

### Added & Improved
- **Refreshed Interface:** Updated the admin workspace layout, typography, navigation, and shared UI components for a cleaner, more consistent experience across pages.
- **Redesigned Settings:** Reorganized system and workspace settings into clearer sections so common configuration tasks are easier to find and manage.
- **Improved Updates Page:** Simplified the System Updates view with clearer status, progress, and update details.
- **Improved App Store:** Refreshed the App Store and Installed Apps views to make browsing, installing, and managing applications simpler.
- **Recovery Screen:** Added a guided recovery screen when an update is interrupted or components are out of sync, allowing owners to inspect the situation and finish the update safely.
- **Automatic Executor Upgrade:** Core updates can now automatically upgrade the Executor first when a newer Executor version is required, without manual steps.
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged.

### Verification
- Verified `@webbios/ui`, `@webbios/api`, and `@webbios/dashboard` typecheck, builds, and unit/integration test suites.

---

## [1.1.0-rc.12] — 2026-12-26 (Release Candidate Preparation — Preview Channel)

> *Note: `1.1.0-rc.11` was not released and is superseded by `1.1.0-rc.12`.*

### Added
- **Workspace "Send to App" Text Handoff:** Added a "Send to App" button on assistant replies in the AI Workspace for installed, active, and authorized Apps that declare text handoff support.
- **Side-by-Side App Pane:** Opens the target App in a pane beside the chat so users can review, edit, and save content without losing the active conversation or interrupting ongoing replies.
- **Unsaved-Changes Warning:** Prompts before closing the App pane, switching conversations, or sending another reply to the App when unsaved edits are present.
- **Text Length Limit:** Enforces a maximum text length before sending content to an App and warns clearly when a reply exceeds the supported limit.
- **Database Migrations:** No database migration is added in this release; existing schemas and data remain unchanged.

### Verification
- Verified `@webbios/api` typecheck and unit/security tests, `@webbios/dashboard` typecheck, unit tests, and production build, and the integrated Workspace text handoff browser test.

---

## [1.1.0-rc.10] — 2026-12-26 (Release Candidate Preparation — Preview Channel)

### Added
- **Owner-Controlled App Lifecycle Recovery UI (`AppDetailModal` & `AppsStorePage`):** Added a fail-closed Owner recovery flow in the Admin Dashboard backed by the existing `POST /v1/admin/updates/operations/:opId/reconcile` endpoint (zero Core API backend or schema changes). Clearly separates read-only readiness verification (`Verify & Activate`) from closing an unrecoverable failed operation to allow a replacement release, strictly requiring cryptographically signed Executor receipt or Core interruption fence proof (a UI checkbox alone is never accepted as technical proof) while preserving existing D1 databases, Workers, custom domains, and migrations.

### Verification
- Verified `@webbios/api` typecheck and unit/security tests (including `recovery_required` Core update lock enforcement, server-side `reconcileOperationRecovery` negative/idempotency checks, and Core `1.1.0-rc.10` alignment) and `@webbios/dashboard` typecheck, 65 unit tests (100% VI/EN parity + Owner Recovery UI negative tests), and production build.

---

## [1.1.0-rc.9] — 2026-12-26 (Release Candidate Preparation — Preview Channel)

### Added
- **Conditional Request Transport (`If-Match` / `ETag`):** Added `If-Match` to permitted CORS request headers and Core Gateway outbound App transport allowlist, and exposed `ETag` in CORS `exposeHeaders` to support RFC 9110 optimistic concurrency (`412 Precondition Failed`) for isolated Business Apps.
- **MFE Host Media Picker Bridge (`MfeHostBridgeV1.openMediaPicker`):** Added a backwards-compatible, permission-checked `openMediaPicker()` method on `MfeHostBridgeV1` backed by the existing Core `MediaManager` UI. Enforces fail-closed media read permissions, blocks private assets by default, returns minimal sanitized metadata only, and aborts cleanly on session revocation or unmount.

### Verification
- Verified `@webbios/api` typecheck and unit/security tests (CORS preflight, `If-Match` forwarding, `ETag` exposure, `412` preservation, and SemVer compatibility range enforcement) and `@webbios/dashboard` typecheck, unit tests, and production build.

---

## [2.1.0-rc.1] — 2026-12-07 (Release Candidate Preparation — Not Published / Not Stable)

> **RC-First & Scope Disclosure:** `2.1.0-rc.1` is a **Release Candidate preparation** baseline for WebbiOS Core and `@webbios/sdk@2.0.0-rc.1`. It does **not** promote to a `stable` channel, does **not** publish packages to public registries automatically, and does **not** claim live DEV or production verification.

### Package Version Matrix (`RC Preparation`)

| Package | Path | Previous | Candidate Version | Publish Readiness |
| :--- | :--- | :---: | :---: | :--- |
| `webbios` (monorepo root) | `package.json` | `2.0.45` | **`2.1.0-rc.1`** | Private workspace root |
| `@webbios/dashboard` | `apps/dashboard/package.json` | `2.0.45` | **`2.1.0-rc.1`** | Private app |
| `@webbios/sdk` | `packages/sdk/package.json` | `1.0.0` | **`2.0.0-rc.1`** | RC candidate (not yet published to npm) |
| `@webbios/api` | `apps/api/package.json` | `1.0.0` | **`1.1.0-rc.1`** | Private Cloudflare Worker |
| `@webbios/db` | `packages/db/package.json` | `1.0.0` | **`1.1.0-rc.1`** | Private Drizzle schema package |
| `@webbios/ui` | `packages/ui/package.json` | `1.0.0` | **`1.1.0-rc.1`** | Private shared UI package |
| `@webbios/cli` | `packages/cli/package.json` | `1.0.0` | **`1.1.0-rc.1`** | **Not publish-ready** (`adm-zip@0.6.1` residual) |
| `@webbios/config` | `packages/config/package.json` | `1.0.0` | `1.0.0` *(unchanged)* | Private internal config |

### Breaking Changes (`@webbios/sdk@2.0.0-rc.1`)

- **Removed `xlsx` export support (`ExportFormat` & `exportData`):**
  - `ExportFormat` (`packages/sdk/src/utils/export.ts`) now supports **only `'csv' | 'txt'`** (`'xlsx'` has been removed). Calling `exportData()` with `'xlsx'` fails closed by throwing an explicit error rather than producing an unverified workbook.
  - **Migration:** Replace `format: 'xlsx'` with `format: 'csv'` (RFC 4180 UTF-8 with BOM + OWASP spreadsheet formula-injection sanitization via `sanitizeCsvCell` / `formatCsvContent`) or `format: 'txt'` (`formatTxtContent`).
- **Deprecated Legacy HS256 Middleware (`@webbios/sdk/server`):**
  - `authMiddleware` (`packages/sdk/src/middlewares/auth.ts`) is formally marked **`@deprecated`** via JSDoc with zero runtime change. It remains isolated strictly for legacy shared-DB consumers and refuses ES256 `wb-delegation+jwt` / `X-WebbiOS-Delegation` downgrade fail-closed.
  - New isolated App Workers **must** use `createDelegationAuthMiddleware` and `requireDelegatedScopes` (`@webbios/sdk/server`).

### Ratified Foundation Architecture Contracts (`OFFICIAL — EFFECTIVE`)

- [`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md) — **`v1.1.0 — OFFICIAL — EFFECTIVE`** (`07/12/2026`):
  - Enforces ES256 `wb-delegation+jwt` with mandatory `epoch`, hard maximum **`TTL <= 60s`** (`clock skew <= 5s`, superseding `v1.0.0`'s `<= 120s`), monotonic `revocation_epoch`, Broker Client Assertion (`wb-broker-assertion+jwt`, **`TTL <= 30s`**) with single-use `jti` replay protection, explicit `401`/`503` fail-closed semantics, and canonical Core/Gateway actor documentation.
- [`architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md) — **`v2.0.0 — OFFICIAL — EFFECTIVE`** (`07/12/2026`):
  - Ratifies Source Manifest Schema `v2.0.0`, Broker User Proof (`wb-broker-user-proof+jwt`, `TTL <= 30s`, `src_method`/`src_route`/`grant_fp` binding), and App-Declared Audit Events (`POST /v1/broker/core/audit/events`).
  - Preserves Layer 2A Signed Release Descriptor (`schemaVersion: "1.0.0"`) unchanged as **`OFFICIAL — EFFECTIVE`**.

### Security, Validation & Release Workflow Hardening

- **Canonical Actor Identity (`apps/api`):** Standardized `sub` / `authType` separation across `rate-limiter.ts`, `ai.ts`, and `chatbot/{bots,chat,knowledge}.ts` (`user_<sub>` vs `api_key_<sub>`, preserving `wb_audit_logs.user_id` FK integrity). Note: Gateway API-key delegation calls (`/v1/apps/:slug/*`) currently emit `sub = wb_api_keys.id` — downstream App Workers must treat `sub` as an opaque actor identifier and never assume `wb_users.id`.
- **Drizzle ORM / Kit Upgrade (`apps/api`, `packages/db`):** Upgraded `drizzle-orm` to `^0.45.4` and `drizzle-kit` to `^0.31.11` with zero mutation to historical SQL migrations (`0000`–`0019`) and isolated local SQLite regression coverage (live Cloudflare D1 verification remains pending isolated DEV testing).
- **CLI Subprocess Hardening (`@webbios/cli`):** Removed legacy `child_process` / `execSync` shell-interpolation helpers in `packages/cli/src/utils/{cloudflare,d1}.ts` with fail-closed `CLI_SUBPROCESS_DISABLED` stubs and regression tests (`cli-safety.test.ts`).
- **Release Workflow Cleanup (`.github/workflows/release-core.yml`):**
  - Removed the legacy external Platform registration HTTP `POST` step and its secret/URL dependencies (`PLATFORM_ADMIN_SECRET`, `PLATFORM_REGISTER_URL`).
  - Enforced strict SemVer & RC tag validation (`vX.Y.Z` and `vX.Y.Z-rc.N`) matching root `package.json` and workspace manifests, least-privilege `permissions: contents: read`, SHA-pinned GitHub Actions, frozen lockfile install, strict typecheck, `@webbios/sdk` / `@webbios/dashboard` / `@webbios/cli` builds, local `@webbios/api` bundle verification, and security/deploy-guard tests.
  - Zero external network side effects, zero automatic deployment, and zero automatic package publishing.

### Unchanged & Deferred Boundaries

- **Legacy CRM / Wiki Runtime:** No runtime changes to legacy CRM or Wiki routes.
- **Deferred / Not Verified:** Live Cloudflare DEV deployment & D1 migration runtime verification, MFE runtime federation, `stable` channel promotion / downgrade flows, `/v1/broker/core/me`, and `@webbios/cli` public registry publishing (`adm-zip@0.6.1` residual).

---

## [1.0.0] — Historical Baseline

- Initial public monorepo baseline (`v1.0.0` tag and `v1.0.0 — OFFICIAL — EFFECTIVE` architecture specifications preserved at `f6e87a5ff318e98adc673ee534510a2f3bb41325` and `c729d38e46c1383edaf7e5f6ad8ecc6dba0a8e7c`).
