# AGENTS — WebbiOS Core (`cbcgroupteam/WebbiOS`)

> **STATUS: `v1.0.0 — PENDING ACTIVATION GATE (5/5 REPO ACTIVATION MERGES)`**
> This `AGENTS.md` file (`v1.0.0`) is **PENDING ACTIVATION** and **does NOT override existing build/release workflows or repository policies until all 5/5 cross-repository activation PRs are reviewed, merged, and verified**.
> It **does NOT authorize** unapproved code changes, infrastructure changes, deployments, migrations, or removals. Activation across the ecosystem occurs **only** after full 5/5 activation completion (never partway through a partial merge).

---

## 1. Repository Scope & Public Boundary

`cbcgroupteam/WebbiOS` is the **PUBLIC open-source** (AGPLv3) repository for the **WebbiOS Core** monorepo (`pnpm` + `Turborepo`).

### Strict Public-Safe Rules (Always Enforced)
- **Never commit or reference** private repositories, private issue trackers, internal company strategy documents, commercial account/billing details, infrastructure IDs (Cloudflare Account/Zone/D1/KV/R2 IDs), secrets, tokens, API keys, passwords, PII, or local developer filesystem paths.
- **Never commit** untracked local files or directories excluded by `.gitignore` (such as local `docs/`, `scripts/`, `branding/`, `.env*`, or `wrangler.*.toml`).
- **Never embed** tenant-specific or vertical-specific business logic into Core; Core provides generic platform primitives only.

---

## 2. Monorepo Orientation

- `apps/api` (`@webbios/api`): Cloudflare Worker API built with Hono + Drizzle ORM (D1).
- `apps/dashboard` (`@webbios/dashboard`): Vite + React + Tailwind admin shell with Module Federation host support.
- `apps/storefront-engine` (`webbios-storefront-engine`): Legacy edge storefront renderer *(do not remove or break without verified migration of dependent sites)*.
- `packages/db` (`@webbios/db`): Core Drizzle D1 schema (`wb_*`).
- `packages/sdk` (`@webbios/sdk`): Shared TypeScript SDK and Hono middlewares.
- `packages/ui` (`@webbios/ui`): Shared Dashboard UI components.
- `packages/storefront-ui` (`@webbios/storefront-ui`): Legacy storefront UI components.
- `packages/cli` (`@webbios/cli`): Developer CLI tooling.
- `architecture/`: Target technical architecture specifications (`v1.0.0 — Pending Activation Gate 5/5`; distinguishes As-Built codebase from Target specifications).

---

## 3. Working Guidelines for AI Agents

1. **Read Before Editing:** Inspect `package.json`, `pnpm-workspace.yaml`, `turbo.json`, and target source files before proposing changes. Distinguish clearly between **As-Built** code and **Target** architecture specifications.
2. **Minimal, Scoped Changes:** Modify only files explicitly approved for the current task. Never run `git add .` or `git add -A` when untracked files exist; stage explicit paths only.
3. **Preserve Critical Files:** Never delete or alter `LICENSE` (AGPLv3), `apps/dashboard/public/robots.txt`, or `apps/storefront-engine/public/robots.txt` without explicit approval.
4. **Security & Verification:**
   - Enforce fail-closed authentication and deny-by-default authorization on all new or updated endpoints.
   - Never add hardcoded secrets, fallback JWT keys, or destructive default database migrations (`DROP TABLE`).
   - Run real local verification (`pnpm` typecheck/build/lint/tests appropriate to the modified package) and report honest `VERIFIED` vs `NOT VERIFIED` results.
5. **No Unapproved Releases or Deployments:**
   - Never push Git tags (`v*` triggers `.github/workflows/release-core.yml`), never run `deploy:*` scripts, never modify Cloudflare resources or D1 schemas remotely, and never force-push or rewrite Git history without explicit maintainer authorization.

---

## 4. Reference Architecture Specifications (`v1.0.0 — Pending Activation Gate`)

- [`architecture/CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md)
- [`architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md)
- [`architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md)
- [`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md)
- [`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)
