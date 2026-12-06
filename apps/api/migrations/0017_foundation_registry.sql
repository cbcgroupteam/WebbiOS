-- Additive forward-only Foundation Registry migration (expand-contract, no DROP statements)
-- 1. Media visibility column (deny-by-default: 'private')
ALTER TABLE `wb_media` ADD COLUMN `visibility` text NOT NULL DEFAULT 'private' CHECK (`visibility` IN ('public', 'private'));
CREATE INDEX IF NOT EXISTS `idx_wb_media_visibility` ON `wb_media` (`visibility`);

-- 2. Layer 3 Local Installation Registry with monotonic revocation_epoch and tombstone protection
CREATE TABLE IF NOT EXISTS `wb_local_installations` (
  `slug` text PRIMARY KEY NOT NULL,
  `release_id` text NOT NULL,
  `desired_version` text NOT NULL,
  `observed_version` text,
  `desired_digest` text NOT NULL,
  `observed_digest` text,
  `status` text NOT NULL DEFAULT 'installed_inactive' CHECK (`status` IN ('installed_inactive', 'active', 'disabled', 'uninstalled', 'recovery_required')),
  `revocation_epoch` integer NOT NULL DEFAULT 1 CHECK (`revocation_epoch` >= 1),
  `manifest_json` text NOT NULL,
  `routes_allowlist_json` text NOT NULL DEFAULT '{"public":[],"admin":[]}',
  `dependencies_json` text NOT NULL DEFAULT '{"required":[],"optional":[]}',
  `asset_integrity_json` text NOT NULL DEFAULT '{}',
  `last_readiness_at` text,
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS `idx_wb_local_installations_status` ON `wb_local_installations` (`status`);
CREATE INDEX IF NOT EXISTS `idx_wb_local_installations_epoch` ON `wb_local_installations` (`revocation_epoch`);

-- Strictly enforce next_epoch > current_epoch whenever revocation_epoch is updated
CREATE TRIGGER IF NOT EXISTS `trg_wb_local_installations_monotonic_epoch`
BEFORE UPDATE OF `revocation_epoch` ON `wb_local_installations`
WHEN NEW.`revocation_epoch` <= OLD.`revocation_epoch`
BEGIN
  SELECT RAISE(ABORT, 'ERR_MONOTONIC_EPOCH_VIOLATION');
END;

-- Prevent deleting installation tombstones so revocation_epoch can never be reset via delete + re-insert
CREATE TRIGGER IF NOT EXISTS `trg_wb_local_installations_no_delete_tombstone`
BEFORE DELETE ON `wb_local_installations`
BEGIN
  SELECT RAISE(ABORT, 'ERR_TOMBSTONE_DELETE_FORBIDDEN');
END;

-- 3. Trusted Provisioned Hostname Control-Plane Mapping
CREATE TABLE IF NOT EXISTS `wb_provisioned_hosts` (
  `origin_host` text PRIMARY KEY NOT NULL,
  `slug` text NOT NULL UNIQUE,
  `instance_id` text NOT NULL,
  `worker_script_id` text NOT NULL,
  `release_digest` text NOT NULL,
  `descriptor_kid` text NOT NULL,
  `adapter_plan_id` text NOT NULL,
  `status` text NOT NULL DEFAULT 'provisioned' CHECK (`status` IN ('provisioned', 'revoked')),
  `provisioned_at` text NOT NULL DEFAULT (datetime('now')),
  `revoked_at` text
);
CREATE UNIQUE INDEX IF NOT EXISTS `idx_wb_provisioned_hosts_slug` ON `wb_provisioned_hosts` (`slug`);
CREATE INDEX IF NOT EXISTS `idx_wb_provisioned_hosts_status` ON `wb_provisioned_hosts` (`status`);
CREATE INDEX IF NOT EXISTS `idx_wb_provisioned_hosts_instance` ON `wb_provisioned_hosts` (`instance_id`);

-- 4. Local Resource Mapping (logical -> physical refs, zero secrets)
CREATE TABLE IF NOT EXISTS `wb_local_resources` (
  `id` text PRIMARY KEY NOT NULL,
  `slug` text NOT NULL,
  `logical_name` text NOT NULL,
  `resource_type` text NOT NULL CHECK (`resource_type` IN ('d1', 'r2', 'kv')),
  `physical_ref` text NOT NULL,
  `retention_policy` text NOT NULL DEFAULT 'retain' CHECK (`retention_policy` IN ('retain')),
  `status` text NOT NULL DEFAULT 'active' CHECK (`status` IN ('active', 'retained', 'purged')),
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_local_resources_slug_logical_type` ON `wb_local_resources` (`slug`, `logical_name`, `resource_type`);
CREATE INDEX IF NOT EXISTS `idx_wb_local_resources_slug` ON `wb_local_resources` (`slug`);

-- 5. Per-Instance Operation Journal & Atomic Execution Lock
CREATE TABLE IF NOT EXISTS `wb_operation_journal` (
  `op_id` text PRIMARY KEY NOT NULL,
  `instance_lock_key` text NOT NULL,
  `operation_type` text NOT NULL CHECK (`operation_type` IN ('install', 'update', 'disable', 'uninstall', 'reinstall', 'rollback', 'core_update')),
  `target_slug` text NOT NULL,
  `plan_hash` text NOT NULL,
  `state` text NOT NULL DEFAULT 'planned' CHECK (`state` IN ('planned', 'approved', 'locked_executing', 'verifying', 'succeeded', 'failed', 'compensated', 'recovery_required')),
  `steps_json` text NOT NULL DEFAULT '[]',
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS `idx_wb_op_journal_lock` ON `wb_operation_journal` (`instance_lock_key`, `state`);
CREATE INDEX IF NOT EXISTS `idx_wb_op_journal_target` ON `wb_operation_journal` (`target_slug`, `created_at`);
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_op_journal_active_lock` ON `wb_operation_journal` (`instance_lock_key`) WHERE `state` IN ('locked_executing', 'verifying');

-- 6. Immutable Ordered Migration Journal
CREATE TABLE IF NOT EXISTS `wb_migration_journal` (
  `id` text PRIMARY KEY NOT NULL,
  `owner_slug` text NOT NULL,
  `migration_id` text NOT NULL,
  `sha256` text NOT NULL,
  `status` text NOT NULL DEFAULT 'applied' CHECK (`status` IN ('applied', 'failed')),
  `applied_at` text NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_migration_journal_owner_migration` ON `wb_migration_journal` (`owner_slug`, `migration_id`);

-- 7. Minimal Theme Manager Inventory
CREATE TABLE IF NOT EXISTS `wb_themes` (
  `slug` text PRIMARY KEY NOT NULL,
  `name` text NOT NULL,
  `framework` text NOT NULL,
  `version` text NOT NULL,
  `mapped_domain` text,
  `deployment_ref` text,
  `status` text NOT NULL DEFAULT 'inactive' CHECK (`status` IN ('active', 'inactive')),
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS `idx_wb_themes_status` ON `wb_themes` (`status`);
CREATE INDEX IF NOT EXISTS `idx_wb_themes_domain` ON `wb_themes` (`mapped_domain`);
