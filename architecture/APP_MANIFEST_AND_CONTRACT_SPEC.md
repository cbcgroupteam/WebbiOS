# WebbiOS App Manifest, Dependency & Service Contract Specification

> **STATUS: `v1.0.0 — PENDING ACTIVATION GATE (5/5 REPO ACTIVATION MERGES)`**
> Technical specification **`v1.0.0`** (staged baseline merged). **Pending Activation Gate:** Becomes effective only after all **5/5** repository activation PR merges and final manifest verification. Not yet implemented in `@webbios/api`, `@webbios/cli`, or `@webbios/sdk`. Always distinguish **As-Built** behavior from **Target** contracts.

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
