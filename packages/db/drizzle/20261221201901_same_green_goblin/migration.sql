CREATE TABLE `stack_config_archive` (
	`id` text PRIMARY KEY,
	`repository_id` text NOT NULL,
	`relative_path` text NOT NULL,
	`name` text NOT NULL,
	`env_vars` text DEFAULT '[]' NOT NULL,
	`secrets` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_stack_config_archive_repository_id_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stack_config_archive_identity_idx` ON `stack_config_archive` (`repository_id`,`relative_path`,`name`);