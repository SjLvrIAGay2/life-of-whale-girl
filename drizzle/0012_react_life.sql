CREATE TABLE `life_bookmarks` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`title` text NOT NULL,
	`source` text NOT NULL,
	`question` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`continuation` text,
	`level` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `life_events` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`scope` text NOT NULL,
	`at` integer NOT NULL,
	`detail` text DEFAULT '' NOT NULL,
	`noticed` integer,
	`session` text
);
--> statement-breakpoint
CREATE INDEX `life_unnoticed` ON `life_events` (`noticed`,`at`);--> statement-breakpoint
CREATE INDEX `life_event_target` ON `life_events` (`kind`,`ref`,`at`);--> statement-breakpoint
CREATE TABLE `life_log` (
	`seq` integer PRIMARY KEY NOT NULL,
	`session` text NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`scope` text NOT NULL,
	`data` text NOT NULL,
	FOREIGN KEY (`session`) REFERENCES `life_sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `life_history` ON `life_log` (`session`,`seq`);--> statement-breakpoint
CREATE TABLE `life_passages` (
	`book` text NOT NULL,
	`part` integer NOT NULL,
	`body` text NOT NULL,
	`duration` integer NOT NULL,
	PRIMARY KEY(`book`, `part`),
	FOREIGN KEY (`book`) REFERENCES `life_bookmarks`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "life_positive_duration" CHECK("life_passages"."duration">0)
);
--> statement-breakpoint
CREATE TABLE `life_serial` (
	`prefix` text PRIMARY KEY NOT NULL,
	`value` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `life_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`opened` integer NOT NULL,
	`persona` text NOT NULL,
	`ended` integer,
	`reason` text,
	`handoff` text,
	`memory_cursor` integer DEFAULT 0 NOT NULL,
	`recycled` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `life_one_awake` ON `life_sessions` ((1)) WHERE "life_sessions"."ended" IS NULL;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `token` text;
--> statement-breakpoint
CREATE TRIGGER life_phone AFTER INSERT ON messages
WHEN NEW.side='in' AND NEW.peer LIKE 'qq-%' AND NEW.handled_at IS NULL
BEGIN
  INSERT INTO life_events(id,kind,ref,scope,at) VALUES('mail/'||NEW.id,'mail',NEW.id,'chat:'||NEW.peer,NEW.made);
END;
