-- Migration: Add Chatbot Schema to Core Kernel
-- Tables: wb_chatbot_profiles, wb_chatbot_knowledge, wb_chatbot_sessions, wb_chatbot_messages

CREATE TABLE IF NOT EXISTS `wb_chatbot_profiles` (
  `id` text PRIMARY KEY NOT NULL,
  `name` text NOT NULL,
  `description` text,
  `type` text NOT NULL DEFAULT 'public',
  `chat_model_config_id` text REFERENCES `wb_ai_model_configs`(`id`) ON DELETE SET NULL,
  `system_prompt` text,
  `welcome_message` text DEFAULT 'Xin chào! Tôi có thể giúp gì cho bạn?',
  `tone` text DEFAULT 'professional',
  `theme_color` text DEFAULT '#6366f1',
  `avatar_url` text,
  `visibility` text DEFAULT 'public',
  `allowed_roles` text DEFAULT '[]',
  `is_active` integer NOT NULL DEFAULT 1,
  `created_by` text,
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS `idx_wb_bot_profiles_type` ON `wb_chatbot_profiles` (`type`);
CREATE INDEX IF NOT EXISTS `idx_wb_bot_profiles_active` ON `wb_chatbot_profiles` (`is_active`);

CREATE TABLE IF NOT EXISTS `wb_chatbot_knowledge` (
  `id` text PRIMARY KEY NOT NULL,
  `bot_id` text NOT NULL REFERENCES `wb_chatbot_profiles`(`id`) ON DELETE CASCADE,
  `source_type` text NOT NULL,
  `source_id` text,
  `name` text NOT NULL,
  `sync_status` text DEFAULT 'pending',
  `last_sync_at` text,
  `created_at` text NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS `idx_wb_bot_knowledge_bot` ON `wb_chatbot_knowledge` (`bot_id`);

CREATE TABLE IF NOT EXISTS `wb_chatbot_sessions` (
  `id` text PRIMARY KEY NOT NULL,
  `bot_id` text NOT NULL REFERENCES `wb_chatbot_profiles`(`id`) ON DELETE CASCADE,
  `user_id` text,
  `visitor_id` text,
  `title` text DEFAULT 'New Chat',
  `status` text DEFAULT 'active',
  `created_at` text NOT NULL DEFAULT (datetime('now')),
  `updated_at` text NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS `idx_wb_bot_sessions_bot` ON `wb_chatbot_sessions` (`bot_id`);
CREATE INDEX IF NOT EXISTS `idx_wb_bot_sessions_user` ON `wb_chatbot_sessions` (`user_id`);
CREATE INDEX IF NOT EXISTS `idx_wb_bot_sessions_visitor` ON `wb_chatbot_sessions` (`visitor_id`);

CREATE TABLE IF NOT EXISTS `wb_chatbot_messages` (
  `id` text PRIMARY KEY NOT NULL,
  `session_id` text NOT NULL REFERENCES `wb_chatbot_sessions`(`id`) ON DELETE CASCADE,
  `role` text NOT NULL,
  `content` text NOT NULL,
  `tokens_used` integer DEFAULT 0,
  `latency_ms` integer DEFAULT 0,
  `feedback` text,
  `created_at` text NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS `idx_wb_bot_messages_session` ON `wb_chatbot_messages` (`session_id`);
