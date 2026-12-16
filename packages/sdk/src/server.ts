/**
 * Server-side WebbiOS SDK entry point (`@webbios/sdk/server`).
 *
 * Exports fail-closed Foundation ES256 Delegation Auth middlewares for
 * independent App Workers (`verifyCoreDelegation`, `requireDelegatedScopes`,
 * `createJwksResolver`, etc.), legacy Core-local Hono auth/RBAC middlewares,
 * and audit logging utilities.
 *
 * @packageDocumentation
 */
export * from './middlewares/auth';
export * from './middlewares/rbac';
export * from './middlewares/delegation';
export * from './utils/audit';
