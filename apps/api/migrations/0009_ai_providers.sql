-- Migration: Add AI Provider tables to Core Kernel
-- Tables: wb_ai_providers, wb_ai_model_configs

CREATE TABLE IF NOT EXISTS `wb_ai_providers` (
  `id` text PRIMARY KEY NOT NULL,
  `provider` text NOT NULL,
  `display_name` text NOT NULL,
  `credentials_enc` text,
  `is_active` integer NOT NULL DEFAULT 1,
  `last_health_check` text,
  `health_status` text NOT NULL DEFAULT 'unknown',
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS `idx_wb_ai_providers_provider` ON `wb_ai_providers` (`provider`);
CREATE INDEX IF NOT EXISTS `idx_wb_ai_providers_active` ON `wb_ai_providers` (`is_active`);

CREATE TABLE IF NOT EXISTS `wb_ai_model_configs` (
  `id` text PRIMARY KEY NOT NULL,
  `provider_id` text NOT NULL REFERENCES `wb_ai_providers`(`id`) ON DELETE CASCADE,
  `model_type` text NOT NULL,
  `model_id` text NOT NULL,
  `display_name` text NOT NULL,
  `max_tokens` integer NOT NULL DEFAULT 4096,
  `temperature` real NOT NULL DEFAULT 0.7,
  `dimensions` integer,
  `is_default_chat` integer NOT NULL DEFAULT 0,
  `is_default_embedding` integer NOT NULL DEFAULT 0,
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS `idx_wb_ai_models_provider` ON `wb_ai_model_configs` (`provider_id`);
CREATE INDEX IF NOT EXISTS `idx_wb_ai_models_type` ON `wb_ai_model_configs` (`model_type`);
CREATE INDEX IF NOT EXISTS `idx_wb_ai_models_default_chat` ON `wb_ai_model_configs` (`is_default_chat`);
CREATE INDEX IF NOT EXISTS `idx_wb_ai_models_default_embed` ON `wb_ai_model_configs` (`is_default_embedding`);
