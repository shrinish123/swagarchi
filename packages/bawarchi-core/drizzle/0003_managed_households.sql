CREATE TABLE `managed_households` (
	`id` text PRIMARY KEY NOT NULL,
	`caregiver_id` text NOT NULL,
	`label` text NOT NULL,
	`address_id` text NOT NULL,
	`note` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `managed_caregiver_idx` ON `managed_households` (`caregiver_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `managed_caregiver_label_idx` ON `managed_households` (`caregiver_id`,`label`);