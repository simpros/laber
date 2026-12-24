ALTER TABLE `backup_jobs` ADD `backup_before_deploy` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `backup_jobs` ADD `backup_continue_on_failure` integer DEFAULT false NOT NULL;