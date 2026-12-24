CREATE TABLE `__saved_backup_jobs` AS SELECT * FROM `backup_jobs`;
--> statement-breakpoint
CREATE TABLE `__saved_backup_runs` AS SELECT * FROM `backup_runs`;
--> statement-breakpoint
CREATE TABLE `__saved_backup_artifacts` AS SELECT * FROM `backup_artifacts`;
--> statement-breakpoint
DROP TABLE `backup_jobs`;
--> statement-breakpoint
CREATE TABLE `backup_jobs` (
	`id` text PRIMARY KEY,
	`stack_id` text,
	`name` text NOT NULL UNIQUE,
	`enabled` integer DEFAULT true NOT NULL,
	`schedule` text,
	`recipe` text NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`keep_count` integer,
	`keep_days` integer,
	`backup_before_deploy` integer DEFAULT false NOT NULL,
	`backup_continue_on_failure` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_backup_jobs_stack_id_stacks_id_fk` FOREIGN KEY (`stack_id`) REFERENCES `stacks`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
INSERT INTO `backup_jobs` (`id`, `stack_id`, `name`, `enabled`, `schedule`, `recipe`, `config`, `keep_count`, `keep_days`, `backup_before_deploy`, `backup_continue_on_failure`, `created_at`, `updated_at`)
SELECT `id`, `stack_id`, `name`, `enabled`, `schedule`, `recipe`, `config`, `keep_count`, `keep_days`, `backup_before_deploy`, `backup_continue_on_failure`, `created_at`, `updated_at` FROM `__saved_backup_jobs`;
--> statement-breakpoint
INSERT INTO `backup_runs` (`id`, `job_id`, `trigger`, `status`, `log`, `error`, `started_at`, `finished_at`)
SELECT `id`, `job_id`, `trigger`, `status`, `log`, `error`, `started_at`, `finished_at` FROM `__saved_backup_runs`;
--> statement-breakpoint
INSERT INTO `backup_artifacts` (`id`, `run_id`, `destination_id`, `key`, `bytes`, `sha256`, `manifest`, `created_at`)
SELECT `id`, `run_id`, `destination_id`, `key`, `bytes`, `sha256`, `manifest`, `created_at` FROM `__saved_backup_artifacts`;
--> statement-breakpoint
CREATE TABLE `backup_job_destinations` (
	`job_id` text NOT NULL,
	`destination_id` text NOT NULL,
	CONSTRAINT `backup_job_destinations_pk` PRIMARY KEY(`job_id`, `destination_id`),
	CONSTRAINT `fk_backup_job_destinations_job_id_backup_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `backup_jobs`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_backup_job_destinations_destination_id_backup_destinations_id_fk` FOREIGN KEY (`destination_id`) REFERENCES `backup_destinations`(`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
INSERT INTO `backup_job_destinations` (`job_id`, `destination_id`)
SELECT `id`, `destination_id` FROM `__saved_backup_jobs` WHERE `destination_id` IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `backup_restores` (
	`id` text PRIMARY KEY,
	`artifact_id` text NOT NULL,
	`job_id` text,
	`status` text DEFAULT 'running' NOT NULL,
	`log` text DEFAULT '' NOT NULL,
	`error` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	CONSTRAINT `fk_backup_restores_artifact_id_backup_artifacts_id_fk` FOREIGN KEY (`artifact_id`) REFERENCES `backup_artifacts`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_backup_restores_job_id_backup_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `backup_jobs`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
DROP TABLE `__saved_backup_jobs`;
--> statement-breakpoint
DROP TABLE `__saved_backup_runs`;
--> statement-breakpoint
DROP TABLE `__saved_backup_artifacts`;
