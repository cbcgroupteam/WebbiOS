-- Additive forward-only App Public Address migration (expand-contract, no DROP statements)
-- 1. Nullable subtype marker on wb_operation_journal so existing uq_wb_op_journal_active_lock
--    enforces one active operation at a time per site across Core updates, App updates, and public address attaches.
ALTER TABLE `wb_operation_journal` ADD COLUMN `operation_subtype` text;
-- Restate the older indexes of this table unchanged: the Executor accepts only indexes declared in the signed set.
CREATE INDEX IF NOT EXISTS `idx_wb_op_journal_lock` ON `wb_operation_journal` (`instance_lock_key`, `state`);
CREATE INDEX IF NOT EXISTS `idx_wb_op_journal_target` ON `wb_operation_journal` (`target_slug`, `created_at`);
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_op_journal_active_lock` ON `wb_operation_journal` (`instance_lock_key`) WHERE `state` IN ('locked_executing', 'verifying');
CREATE INDEX IF NOT EXISTS `idx_wb_op_journal_subtype` ON `wb_operation_journal` (`operation_subtype`, `target_slug`, `created_at`);

-- 2. Generic App Public Addresses registry (one address per App, unique hostname across all Apps)
CREATE TABLE IF NOT EXISTS `wb_app_public_addresses` (
  `id` text PRIMARY KEY NOT NULL,
  `slug` text NOT NULL UNIQUE,
  `hostname` text NOT NULL UNIQUE,
  `label` text NOT NULL,
  `worker_script_id` text NOT NULL,
  `instance_id` text NOT NULL,
  `status` text NOT NULL DEFAULT 'creating' CHECK (`status` IN ('creating', 'being_prepared', 'working', 'needs_attention')),
  `attached_at` text,
  `last_checked_at` text,
  `reachable_at` text,
  `consecutive_failures` integer NOT NULL DEFAULT 0 CHECK (`consecutive_failures` >= 0),
  `first_failed_at` text,
  `last_op_id` text,
  `last_error_code` text,
  `last_error_detail` text,
  `conflict_kind` text CHECK (`conflict_kind` IS NULL OR `conflict_kind` IN ('another_app', 'another_worker', 'dns_record')),
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_app_public_addresses_slug` ON `wb_app_public_addresses` (`slug`);
CREATE UNIQUE INDEX IF NOT EXISTS `uq_wb_app_public_addresses_hostname` ON `wb_app_public_addresses` (`hostname`);
CREATE INDEX IF NOT EXISTS `idx_wb_app_public_addresses_status` ON `wb_app_public_addresses` (`status`);
