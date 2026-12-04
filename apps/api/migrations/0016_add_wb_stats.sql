CREATE TABLE IF NOT EXISTS `wb_stats` (
  `app_slug` text NOT NULL,
  `entity` text NOT NULL,
  `metric` text NOT NULL,
  `value` integer NOT NULL DEFAULT 0,
  `updated_at` text NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (`app_slug`, `entity`, `metric`)
);
