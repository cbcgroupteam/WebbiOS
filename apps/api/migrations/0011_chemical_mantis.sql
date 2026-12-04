CREATE TABLE `wb_chatbot_templates` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`system_prompt` text,
	`welcome_message` text,
	`theme_color` text DEFAULT '#6366f1',
	`translations` text,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
