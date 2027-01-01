ALTER TABLE `wb_media` ADD COLUMN `storage_bucket` text NOT NULL DEFAULT 'STORAGE' CHECK (`storage_bucket` IN ('STORAGE', 'PUBLIC_STORAGE'));
-- Restate all older indexes of wb_media unchanged so Executor incremental schema verification accepts the ALTER TABLE.
CREATE UNIQUE INDEX IF NOT EXISTS `wb_media_r2_key_unique` ON `wb_media` (`r2_key`);
CREATE INDEX IF NOT EXISTS `idx_wb_media_type` ON `wb_media` (`mime_type`);
CREATE INDEX IF NOT EXISTS `idx_wb_media_created` ON `wb_media` (`created_at`);
CREATE INDEX IF NOT EXISTS `idx_wb_media_parent` ON `wb_media` (`parent_id`);
CREATE INDEX IF NOT EXISTS `idx_wb_media_visibility` ON `wb_media` (`visibility`);
CREATE INDEX IF NOT EXISTS `idx_wb_media_storage_bucket` ON `wb_media` (`storage_bucket`);
