CREATE TABLE `wb_ai_document_chunks` (
	`id` text PRIMARY KEY NOT NULL,
	`source_type` text NOT NULL,
	`source_id` text NOT NULL,
	`content` text NOT NULL,
	`metadata` text,
	`vector_id` text,
	`token_count` integer DEFAULT 0,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_wb_ai_chunks_source` ON `wb_ai_document_chunks` (`source_type`,`source_id`);