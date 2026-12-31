import { sqliteTable, text, integer, primaryKey, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

/**
 * WebbiOS Foundation Registry, Key Lifecycle & Broker Replay Schema
 * Engine: Cloudflare D1 (SQLite) — additive forward-only tables (0017 / 0018 / 0019)
 */

// ============================================================
// 1. wb_local_installations — Layer 3 Local Installation Registry
// ============================================================
export const wbLocalInstallations = sqliteTable('wb_local_installations', {
  slug: text('slug').primaryKey(),
  releaseId: text('release_id').notNull(),
  desiredVersion: text('desired_version').notNull(),
  observedVersion: text('observed_version'),
  desiredDigest: text('desired_digest').notNull(),
  observedDigest: text('observed_digest'),
  status: text('status').notNull().default('installed_inactive'), // installed_inactive | active | disabled | uninstalled | recovery_required
  revocationEpoch: integer('revocation_epoch').notNull().default(1),
  manifestJson: text('manifest_json').notNull(),
  routesAllowlistJson: text('routes_allowlist_json').notNull().default('{"public":[],"admin":[]}'),
  dependenciesJson: text('dependencies_json').notNull().default('{"required":[],"optional":[]}'),
  assetIntegrityJson: text('asset_integrity_json').notNull().default('{}'),
  lastReadinessAt: text('last_readiness_at'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  statusIdx: index('idx_wb_local_installations_status').on(table.status),
  epochIdx: index('idx_wb_local_installations_epoch').on(table.revocationEpoch),
}));

// ============================================================
// 2. wb_provisioned_hosts — Trusted Provisioned Hostname Mapping
// ============================================================
export const wbProvisionedHosts = sqliteTable('wb_provisioned_hosts', {
  originHost: text('origin_host').primaryKey(),
  slug: text('slug').notNull().unique(),
  instanceId: text('instance_id').notNull(),
  workerScriptId: text('worker_script_id').notNull(),
  releaseDigest: text('release_digest').notNull(),
  descriptorKid: text('descriptor_kid').notNull(),
  adapterPlanId: text('adapter_plan_id').notNull(),
  status: text('status').notNull().default('provisioned'), // provisioned | revoked
  provisionedAt: text('provisioned_at').notNull().default(sql`(datetime('now'))`),
  revokedAt: text('revoked_at'),
}, (table) => ({
  slugIdx: uniqueIndex('idx_wb_provisioned_hosts_slug').on(table.slug),
  statusIdx: index('idx_wb_provisioned_hosts_status').on(table.status),
  instanceIdx: index('idx_wb_provisioned_hosts_instance').on(table.instanceId),
}));

// ============================================================
// 3. wb_local_resources — Logical-to-Physical Resource Mapping (zero secrets)
// ============================================================
export const wbLocalResources = sqliteTable('wb_local_resources', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull(),
  logicalName: text('logical_name').notNull(),
  resourceType: text('resource_type').notNull(), // d1 | r2 | kv
  physicalRef: text('physical_ref').notNull(),
  retentionPolicy: text('retention_policy').notNull().default('retain'),
  status: text('status').notNull().default('active'), // active | retained | purged
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  slugLogicalTypeUq: uniqueIndex('uq_wb_local_resources_slug_logical_type').on(
    table.slug,
    table.logicalName,
    table.resourceType
  ),
  slugIdx: index('idx_wb_local_resources_slug').on(table.slug),
}));

// ============================================================
// 4. wb_operation_journal — Per-Instance Operation Lock & Step Journal
// ============================================================
export const wbOperationJournal = sqliteTable('wb_operation_journal', {
  opId: text('op_id').primaryKey(),
  instanceLockKey: text('instance_lock_key').notNull(),
  operationType: text('operation_type').notNull(), // install | update | disable | uninstall | reinstall | rollback | core_update
  operationSubtype: text('operation_subtype'), // nullable marker (e.g. 'attach_address') preserving uq_wb_op_journal_active_lock
  targetSlug: text('target_slug').notNull(),
  planHash: text('plan_hash').notNull(),
  state: text('state').notNull().default('planned'), // planned | approved | locked_executing | verifying | succeeded | failed | compensated | recovery_required
  stepsJson: text('steps_json').notNull().default('[]'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  lockIdx: index('idx_wb_op_journal_lock').on(table.instanceLockKey, table.state),
  targetIdx: index('idx_wb_op_journal_target').on(table.targetSlug, table.createdAt),
  subtypeIdx: index('idx_wb_op_journal_subtype').on(table.operationSubtype, table.targetSlug, table.createdAt),
}));

// ============================================================
// 4b. wb_app_public_addresses — Generic App Public Addresses (1 per App)
// ============================================================
export const wbAppPublicAddresses = sqliteTable('wb_app_public_addresses', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  hostname: text('hostname').notNull().unique(),
  label: text('label').notNull(),
  workerScriptId: text('worker_script_id').notNull(),
  instanceId: text('instance_id').notNull(),
  status: text('status').notNull().default('creating'), // creating | being_prepared | working | needs_attention
  attachedAt: text('attached_at'),
  lastCheckedAt: text('last_checked_at'),
  reachableAt: text('reachable_at'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  firstFailedAt: text('first_failed_at'),
  lastOpId: text('last_op_id'),
  lastErrorCode: text('last_error_code'),
  lastErrorDetail: text('last_error_detail'),
  conflictKind: text('conflict_kind'), // another_app | another_worker | dns_record
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  slugUq: uniqueIndex('uq_wb_app_public_addresses_slug').on(table.slug),
  hostnameUq: uniqueIndex('uq_wb_app_public_addresses_hostname').on(table.hostname),
  statusIdx: index('idx_wb_app_public_addresses_status').on(table.status),
}));

// ============================================================
// 5. wb_migration_journal — Immutable Ordered Migration Journal
// ============================================================
export const wbMigrationJournal = sqliteTable('wb_migration_journal', {
  id: text('id').primaryKey(),
  ownerSlug: text('owner_slug').notNull(),
  migrationId: text('migration_id').notNull(),
  sha256: text('sha256').notNull(),
  status: text('status').notNull().default('applied'), // applied | failed
  appliedAt: text('applied_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  ownerMigrationUq: uniqueIndex('uq_wb_migration_journal_owner_migration').on(
    table.ownerSlug,
    table.migrationId
  ),
}));

// ============================================================
// 6. wb_themes — Minimal Theme Manager Inventory
//    Migration 0019 enforces canonical slug/domain invariants and
//    at most one active theme per canonical domain or default slot.
// ============================================================
export const wbThemes = sqliteTable('wb_themes', {
  slug: text('slug').primaryKey(),
  name: text('name').notNull(),
  framework: text('framework').notNull(),
  version: text('version').notNull(),
  mappedDomain: text('mapped_domain'),
  deploymentRef: text('deployment_ref'),
  status: text('status').notNull().default('inactive'), // active | inactive
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  statusIdx: index('idx_wb_themes_status').on(table.status),
  domainIdx: index('idx_wb_themes_domain').on(table.mappedDomain),
  activeSlotUq: uniqueIndex('uq_wb_themes_active_slot')
    .on(sql`COALESCE(lower(trim(${table.mappedDomain})), '')`)
    .where(sql`${table.status} = 'active'`),
}));

// ============================================================
// 7. wb_signing_keys — Core Asymmetric Issuer Keys (Public JWK & Metadata Only)
// ============================================================
export const wbSigningKeys = sqliteTable('wb_signing_keys', {
  kid: text('kid').primaryKey(),
  alg: text('alg').notNull().default('ES256'),
  publicJwkJson: text('public_jwk_json').notNull(),
  state: text('state').notNull().default('pending'), // pending | active | verify_only | revoked
  activatedAt: text('activated_at'),
  retireAfter: text('retire_after'),
  revokedAt: text('revoked_at'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  stateIdx: index('idx_wb_signing_keys_state').on(table.state),
}));

// ============================================================
// 8. wb_app_client_keys — Per-App Public JWKs for Inter-App Broker Assertions
// ============================================================
export const wbAppClientKeys = sqliteTable('wb_app_client_keys', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull(),
  kid: text('kid').notNull(),
  alg: text('alg').notNull().default('ES256'),
  publicJwkJson: text('public_jwk_json').notNull(),
  state: text('state').notNull().default('pending'), // pending | active | verify_only | revoked
  activatedAt: text('activated_at'),
  retireAfter: text('retire_after'),
  revokedAt: text('revoked_at'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  slugKidUq: uniqueIndex('uq_wb_app_client_keys_slug_kid').on(table.slug, table.kid),
  slugStateIdx: index('idx_wb_app_client_keys_slug_state').on(table.slug, table.state),
}));

// ============================================================
// 9. wb_broker_jti_replay — Atomic Replay Guard for Broker Assertions
// ============================================================
export const wbBrokerJtiReplay = sqliteTable('wb_broker_jti_replay', {
  callerService: text('caller_service').notNull(),
  jti: text('jti').notNull(),
  targetSlug: text('target_slug').notNull(),
  method: text('method').notNull(),
  pathHash: text('path_hash').notNull(),
  bodySha256: text('body_sha256'),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  pk: primaryKey({ columns: [table.callerService, table.jti] }),
  expiresIdx: index('idx_wb_broker_jti_expires').on(table.expiresAt),
}));
