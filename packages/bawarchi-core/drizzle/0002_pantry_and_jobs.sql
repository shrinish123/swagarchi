CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`run_at_minute` integer NOT NULL,
	`weekday_mask` integer NOT NULL,
	`enabled` integer NOT NULL,
	`config_json` text,
	`next_run_at` integer NOT NULL,
	`last_run_at` integer,
	`claimed_at` integer,
	`last_outcome` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `jobs_user_idx` ON `jobs` (`user_id`);--> statement-breakpoint
CREATE INDEX `jobs_due_idx` ON `jobs` (`enabled`,`next_run_at`);--> statement-breakpoint
CREATE TABLE `pantry_items` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`category` text,
	`unit` text NOT NULL,
	`quantity_tenths` integer NOT NULL,
	`threshold_tenths` integer NOT NULL,
	`restock_tenths` integer NOT NULL,
	`last_spin_id` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `pantry_user_idx` ON `pantry_items` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `pantry_user_name_idx` ON `pantry_items` (`user_id`,`name`);