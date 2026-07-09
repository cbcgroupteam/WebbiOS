CREATE TABLE `wb_notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`type` text DEFAULT 'internal' NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`link` text,
	`is_read` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `wb_users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_wb_notifications_user` ON `wb_notifications` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_wb_notifications_created` ON `wb_notifications` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_wb_notifications_read` ON `wb_notifications` (`is_read`);