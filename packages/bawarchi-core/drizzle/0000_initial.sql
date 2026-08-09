CREATE TABLE `messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`direction` text NOT NULL,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`provider_id` text,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `messages_user_at_idx` ON `messages` (`user_id`,`at`);--> statement-breakpoint
CREATE INDEX `messages_provider_idx` ON `messages` (`provider_id`);--> statement-breakpoint
CREATE TABLE `orders` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`proposal_id` text NOT NULL,
	`domain` text NOT NULL,
	`swiggy_order_id` text,
	`outcome` text NOT NULL,
	`total_paise` integer NOT NULL,
	`created_at` integer NOT NULL,
	`reconciled_at` integer
);
--> statement-breakpoint
CREATE INDEX `orders_user_idx` ON `orders` (`user_id`);--> statement-breakpoint
CREATE INDEX `orders_proposal_idx` ON `orders` (`proposal_id`);--> statement-breakpoint
CREATE INDEX `orders_outcome_idx` ON `orders` (`outcome`,`reconciled_at`);--> statement-breakpoint
CREATE TABLE `proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`summary` text NOT NULL,
	`cart_json` text NOT NULL,
	`cart_hash` text NOT NULL,
	`total_paise` integer NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`confirmed_at` integer,
	`confirmed_via` text,
	`executed_at` integer
);
--> statement-breakpoint
CREATE INDEX `proposals_user_idx` ON `proposals` (`user_id`);--> statement-breakpoint
CREATE INDEX `proposals_status_expiry_idx` ON `proposals` (`status`,`expires_at`);--> statement-breakpoint
CREATE TABLE `tool_calls` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`tool` text NOT NULL,
	`domain` text NOT NULL,
	`status` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`attempts` integer NOT NULL,
	`session_id` text,
	`error_code` text,
	`report_id` text,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tool_calls_user_at_idx` ON `tool_calls` (`user_id`,`at`);--> statement-breakpoint
CREATE INDEX `tool_calls_status_idx` ON `tool_calls` (`status`,`at`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`phone_sealed` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`last_inbound_at` integer,
	`default_address_id` text
);
