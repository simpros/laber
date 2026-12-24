CREATE TABLE `backup_artifacts` (
	`id` text PRIMARY KEY,
	`run_id` text NOT NULL,
	`destination_id` text NOT NULL,
	`key` text NOT NULL,
	`bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`manifest` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_backup_artifacts_run_id_backup_runs_id_fk` FOREIGN KEY (`run_id`) REFERENCES `backup_runs`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_backup_artifacts_destination_id_backup_destinations_id_fk` FOREIGN KEY (`destination_id`) REFERENCES `backup_destinations`(`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE `backup_destinations` (
	`id` text PRIMARY KEY,
	`kind` text DEFAULT 'local' NOT NULL,
	`name` text NOT NULL UNIQUE,
	`config` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `backup_jobs` (
	`id` text PRIMARY KEY,
	`stack_id` text,
	`destination_id` text,
	`name` text NOT NULL UNIQUE,
	`enabled` integer DEFAULT true NOT NULL,
	`schedule` text,
	`recipe` text NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`keep_count` integer,
	`keep_days` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_backup_jobs_stack_id_stacks_id_fk` FOREIGN KEY (`stack_id`) REFERENCES `stacks`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_backup_jobs_destination_id_backup_destinations_id_fk` FOREIGN KEY (`destination_id`) REFERENCES `backup_destinations`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `backup_runs` (
	`id` text PRIMARY KEY,
	`job_id` text NOT NULL,
	`trigger` text DEFAULT 'manual' NOT NULL,
	`status` text DEFAULT 'running' NOT NULL,
	`log` text DEFAULT '' NOT NULL,
	`error` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	CONSTRAINT `fk_backup_runs_job_id_backup_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `backup_jobs`(`id`) ON DELETE CASCADE
);
