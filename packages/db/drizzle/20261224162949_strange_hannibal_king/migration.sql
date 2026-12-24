CREATE TABLE `hosts` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL UNIQUE,
	`ssh_host` text NOT NULL,
	`ssh_port` integer DEFAULT 22 NOT NULL,
	`ssh_user` text NOT NULL,
	`ssh_private_key` text,
	`remote_root` text DEFAULT '/opt/laber' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `stacks` ADD `host_id` text REFERENCES hosts(id);