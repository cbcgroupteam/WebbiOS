# WebbiOS App Manifest, Dependency & Service Contract Specification

> **STATUS: `DRAFT — NOT EFFECTIVE`**
> Technical specification **DRAFT** under review. Not yet effective and not yet implemented in `@webbios/api`, `@webbios/cli`, or `@webbios/sdk`. Distinguishes **As-Built** behavior from **Target** contracts.

---

## 1. Purpose & Current Gap (`As-Built` vs `Target`)

- **As-Built:** Existing packaging scripts emit a minimal 4-field metadata object (`appName`, `version`, `buildTime`, `buildType`) with no dependency graph, no declared permissions/routes/resources, no migration digests, and no cryptographic integrity envelope.
- **Target:** A strict **3-layer Manifest Architecture** separating developer intent, immutable signed releases, and per-instance runtime bindings, combined with deterministic dependency resolution and versioned inter-app service contracts.

---

## 2. Three-Layer Manifest Architecture

| Layer | Artifact | Owner / Producer | Mutability | Security Rule |
| :--- | :--- | :--- | :---: | :--- |
| **Layer 1** | `app.manifest.json` (Source Manifest) | App Developer | Versioned in source repo | Declarative intent only. **Never** contains physical resource IDs, account IDs, secrets, arbitrary shell hooks, or untrusted privileged URLs. |
| **Layer 2** | Signed Release Descriptor (`release.json`) | Release Publisher / Control Plane | **Immutable** per `(slug, version)` | Contains exact resolved artifact paths, `SHA-256` digests (frontend bundle, worker bundle, ordered migrations), build provenance, channel (`dev` / `preview` / `stable`), and signature. |
| **Layer 3** | Local Installation Record | Core Instance Local Registry (Core D1) | Managed by Installer / Reconciler | Maps logical resource names to provisioned physical resources and approved transport endpoints, plus `desired` vs `observed` state. **Never stores secrets.** |

---

## 3. Source Manifest v1 Schema Groups (`app.manifest.json`)

Every compliant WebbiOS App declares 12 structured sections:

1. **`schemaVersion`:** Explicit manifest contract version (e.g., `"1.0"`). Unknown major versions fail closed.
2. **`identity`:** Unique `slug` (lowercase DNS-safe pattern `^[a-z][a-z0-9-]{1,31}$`), display `name`, SemVer `version`, `publisher`, and license metadata.
3. **`compatibility`:** Required SemVer ranges for `@webbios/core`, `@webbios/sdk`, and `@webbios/ui`, plus required Cloudflare infrastructure profile (`free` | `standard` | `scale`).
4. **`dependencies`:** Split into `required` and `optional`, referencing provider `slug` + exported **contract name** + SemVer contract range (never referencing another App's internal tables).
5. **`frontend`:** Module Federation remote name, entry filename (`remoteEntry.js`), exposed modules map, Dashboard routes, and shared dependency expectations.
6. **`backend`:** Worker entrypoint descriptor, declared `transport` capability (`https-custom-domain` | `service-binding` | `wfp-dispatch`), health/readiness path, and explicit public vs admin route exposure table.
7. **`permissions` & `capabilities`:** Strictly namespaced permissions (`<slug>.<resource>.<action>`) and capability requirements (e.g., outbound broker calls, R2 media access).
8. **`menus`:** Declarative Dashboard navigation items linked to route and required permission slug (UI visibility only — never a substitute for server authorization).
9. **`resources`:** Logical resource declarations (`d1`: primary DB flag if stateful; `r2`: logical bucket/prefix role; `kv`: cache role; `queues`: optional). Stateless apps declare no D1.
10. **`migrations`:** Ordered list of immutable migration IDs with corresponding SQL file paths (digests pinned in Layer 2).
11. **`lifecycle`:** Readiness check contract, disable behavior, and explicit retention declaration (`uninstallDataPolicy: "retain"` mandatory by default).
12. **`exports`:** Versioned inter-app service contracts (`contractId`, `version`, base route prefix, schema reference) that other Apps may depend upon.

### Illustrative Example (`DRAFT` — Not Final Schema)

```json
{
  "schemaVersion": "1.0",
  "identity": {
    "slug": "sample-app",
    "name": "Sample App",
    "version": "1.0.0",
    "publisher": "first-party"
  },
  "compatibility": {
    "core": ">=3.0.0 <4.0.0",
    "sdk": ">=3.0.0 <4.0.0",
    "ui": ">=3.0.0 <4.0.0",
    "minInfraProfile": "free"
  },
  "dependencies": {
    "required": [],
    "optional": [
      { "slug": "directory", "contract": "directory.contacts.v1", "range": "^1.0.0" }
    ]
  },
  "resources": {
    "d1": { "logicalName": "primary", "required": true },
    "r2": []
  },
  "permissions": [
    { "slug": "sample-app.items.read", "description": "Read items" },
    { "slug": "sample-app.items.write", "description": "Create or update items" }
  ],
  "lifecycle": {
    "readinessPath": "/_internal/ready",
    "uninstallDataPolicy": "retain"
  },
  "exports": [
    { "contract": "sample-app.items.v1", "version": "1.0.0", "routePrefix": "/v1/items" }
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
