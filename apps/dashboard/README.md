# WebbiOS Dashboard (`@webbios/dashboard`)

Admin Dashboard host shell for **WebbiOS Core** built with Vite, React, TypeScript, Tailwind CSS, and Vite Module Federation.

## Responsibilities

- Authentication, RBAC-gated Dynamic App Navigation, system settings, API keys, audit logs, webhooks, and cron jobs
- Unified App Store, File Manager, Theme Manager, and Core / App lifecycle update management
- First-party Micro-Frontend remote app host (`RemoteAppLoader`)

> **Admin UI Design Freeze:** Preserve the existing visual design and functional behavior unless an explicit design change is approved.

## Scripts

```bash
pnpm --filter @webbios/dashboard dev
pnpm --filter @webbios/dashboard typecheck
pnpm --filter @webbios/dashboard lint
pnpm --filter @webbios/dashboard build
pnpm --filter @webbios/dashboard test
```

## Architecture Reference

See [`architecture/CORE_ARCHITECTURE.md`](../../architecture/CORE_ARCHITECTURE.md) and [`architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md`](../../architecture/APP_RUNTIME_GATEWAY_AND_TRANSPORT.md).
