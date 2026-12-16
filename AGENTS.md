# AGENTS — WebbiOS Core (`cbcgroupteam/WebbiOS`)

> **STATUS: `v1.1.0 — OFFICIAL — EFFECTIVE UPON COMPLETED MAINTAINER ADOPTION`** *(Supersedes pinned `v1.0.0`, `05/12/2026`, commit `596340f275945f98b6cbceb7a1ba3367230a2584` / blob `8d6cf085eae5806750169de9a60200bb843666f5` upon completed adoption)*
> This `AGENTS.md` file (`v1.1.0`) is the adopted repository engineering ruleset for **WebbiOS Core**, taking effect upon completed maintainer adoption; prior pinned `v1.0.0` (`596340f2...` / blob `8d6cf085...`) remains authoritative until adoption completes.
> Target capabilities in `architecture/` are directional specifications only and do **not** claim current codebase compliance, nor do they authorize unapproved code changes, infrastructure changes, deployments, migrations, or removals.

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
- `packages/db` (`@webbios/db`): Core Drizzle D1 schema (`wb_*`).
- `packages/sdk` (`@webbios/sdk`): Shared TypeScript SDK and Hono middlewares.
- `packages/ui` (`@webbios/ui`): Shared Dashboard UI components.
- `packages/cli` (`@webbios/cli`): Developer CLI tooling.
- `architecture/`: Target technical architecture specifications (`OFFICIAL — EFFECTIVE`; distinguishes As-Built codebase from Target specifications).

---

## 3. Working Guidelines for AI Agents

1. **Read Before Editing:** Inspect `package.json`, `pnpm-workspace.yaml`, `turbo.json`, and target source files before proposing changes. Distinguish clearly between **As-Built** code and **Target** architecture specifications.
2. **Scoped Autonomy & Protected Invariants:** Work autonomously within the authorized task scope (including ordinary scoped file creation, refactoring, and deletion) while strictly protecting Core kernel architecture, trust boundaries, public contracts, data ownership, and security invariants. Surface material changes to Core kernel, auth/RBAC, signing, contracts, or breaking (`MAJOR`) behavior for explicit maintainer approval before implementation. Never run `git add .` or `git add -A` when untracked files exist; stage explicit paths only.
3. **Preserve Critical Files:** Never delete or alter `LICENSE` (AGPLv3) or `apps/dashboard/public/robots.txt` without explicit approval.
4. **Security & Verification:**
   - Enforce fail-closed authentication and deny-by-default authorization on all new or updated endpoints.
   - Never add hardcoded secrets, fallback JWT keys, or destructive default database migrations (`DROP TABLE`).
   - Run real local verification (`pnpm` typecheck/build/lint/tests appropriate to the modified package) and report honest `VERIFIED` vs `NOT VERIFIED` results.
5. **No Unapproved Releases or Deployments:**
   - Never push Git tags (`v*` triggers `.github/workflows/release-core.yml`), never run `deploy:*` scripts, never modify Cloudflare resources or D1 schemas remotely, and never force-push or rewrite Git history without explicit maintainer authorization.

---

## 4. Reference Architecture Specifications (`OFFICIAL — EFFECTIVE`)

- [`architecture/CORE_ARCHITECTURE.md`](architecture/CORE_ARCHITECTURE.md)
- [`architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md`](architecture/APP_MANIFEST_AND_CONTRACT_SPEC.md)
- [`architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md)
- [`architecture/AUTH_RBAC_AND_DATA_ISOLATION.md`](architecture/AUTH_RBAC_AND_DATA_ISOLATION.md)
- [`architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md`](architecture/CORE_UPDATE_AND_LIFECYCLE_SPEC.md)
