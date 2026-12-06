CREATE EXTENSION IF NOT EXISTS vector VERSION '0.6.0';
--> statement-breakpoint
CREATE TABLE "activities" (
	"id" text PRIMARY KEY NOT NULL,
	"made" bigint NOT NULL,
	"until" bigint NOT NULL,
	"visibility" text NOT NULL,
	"detail" jsonb NOT NULL,
	"ordinal" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "art_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"peer" text,
	"origin" text,
	"work" text,
	"idea" text NOT NULL,
	"style" text NOT NULL,
	"reference" text,
	"state" text NOT NULL,
	"made" bigint NOT NULL,
	"due" bigint NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease" text,
	"art" text,
	"detail" text,
	"promise_id" text,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_association_sources" (
	"association_id" bigint NOT NULL,
	"source_id" text NOT NULL,
	"source_version" integer NOT NULL,
	"experience" text NOT NULL,
	"quote" text NOT NULL,
	"quote_offset" integer NOT NULL,
	"direct" boolean NOT NULL,
	"target_quote" text NOT NULL,
	"target_offset" integer NOT NULL,
	CONSTRAINT "memory_association_sources_association_id_experience_source_id_pk" PRIMARY KEY("association_id","experience","source_id")
);
--> statement-breakpoint
CREATE TABLE "memory_associations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"kind" text NOT NULL,
	"cue_keys" text[] NOT NULL,
	"target_memory_id" text NOT NULL,
	"target_version" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "association_has_cues" CHECK (cardinality(cue_keys)>0)
);
--> statement-breakpoint
CREATE TABLE "chat_images" (
	"id" text PRIMARY KEY NOT NULL,
	"message" text NOT NULL,
	"part" integer NOT NULL,
	"quoted" integer DEFAULT 0 NOT NULL,
	"mime" text NOT NULL,
	"bytes" "bytea" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabin_items" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"body" jsonb NOT NULL,
	"source" text,
	"source_id" text,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabin_previews" (
	"id" text PRIMARY KEY NOT NULL,
	"item" text NOT NULL,
	"action" text NOT NULL,
	"base" text,
	"behavior" text NOT NULL,
	"args" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabin_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"outcome" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabin_types" (
	"id" text PRIMARY KEY NOT NULL,
	"definition" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "channel_state" (
	"id" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "life_context_sources" (
	"session_id" text NOT NULL,
	"frame_no" bigint NOT NULL,
	"source_id" text NOT NULL,
	"source_version" integer NOT NULL,
	CONSTRAINT "life_context_sources_session_id_frame_no_source_id_pk" PRIMARY KEY("session_id","frame_no","source_id")
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"attempt" integer NOT NULL,
	"next_try" bigint DEFAULT 0 NOT NULL,
	"token" text
);
--> statement-breakpoint
CREATE TABLE "drawings" (
	"id" text PRIMARY KEY NOT NULL,
	"made" bigint NOT NULL,
	"scope" text NOT NULL,
	"title" text NOT NULL,
	"svg" text NOT NULL,
	"png" "bytea",
	"ordinal" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_embeddings" (
	"memory_id" text NOT NULL,
	"model_id" text NOT NULL,
	"embedding" vector(512) NOT NULL,
	"body_digest" text NOT NULL,
	"content_version" integer NOT NULL,
	CONSTRAINT "memory_embeddings_memory_id_model_id_pk" PRIMARY KEY("memory_id","model_id")
);
--> statement-breakpoint
CREATE TABLE "life_context_frames" (
	"frame_no" bigserial PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
	"at" bigint NOT NULL,
	"turn_no" integer NOT NULL,
	"attempt_no" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"refs" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "import_review" (
	"memory_id" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "life_bookmarks" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"title" text NOT NULL,
	"source" text NOT NULL,
	"question" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"continuation" text,
	"level" text NOT NULL,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "life_events" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"ref" text NOT NULL,
	"scope" text NOT NULL,
	"at" bigint NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"noticed" bigint,
	"session" text,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "life_log" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"session" text NOT NULL,
	"at" bigint NOT NULL,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
	"data" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "life_passages" (
	"book" text NOT NULL,
	"part" integer NOT NULL,
	"body" text NOT NULL,
	"duration" integer NOT NULL,
	CONSTRAINT "life_passages_book_part_pk" PRIMARY KEY("book","part"),
	CONSTRAINT "life_positive_duration" CHECK ("life_passages"."duration">0)
);
--> statement-breakpoint
CREATE TABLE "life_serial" (
	"prefix" text PRIMARY KEY NOT NULL,
	"value" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "life_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"opened" bigint NOT NULL,
	"persona" text NOT NULL,
	"ended" bigint,
	"reason" text,
	"handoff" jsonb,
	"memory_cursor" bigint DEFAULT 0 NOT NULL,
	"recycled" bigint,
	"ordinal" bigserial NOT NULL,
	"coverage" text DEFAULT 'complete' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memories" (
	"id" text PRIMARY KEY NOT NULL,
	"made" bigint NOT NULL,
	"scope" text NOT NULL,
	"kind" text NOT NULL,
	"body" text NOT NULL,
	"source" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"due" bigint,
	"resolved" integer DEFAULT 0 NOT NULL,
	"topic" text,
	"quote" text,
	"closed_by" text,
	"hidden" integer DEFAULT 0 NOT NULL,
	"category" text,
	"expires" bigint,
	"details" jsonb,
	"ordinal" bigserial NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"time_basis" text DEFAULT 'record' NOT NULL,
	"content_version" integer DEFAULT 1 NOT NULL,
	"search_document" "tsvector" NOT NULL,
	"tokenizer_version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"topic" text NOT NULL,
	"mode" text NOT NULL,
	"made" bigint NOT NULL,
	"terms" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_sources" (
	"memory_id" text NOT NULL,
	"source_id" text NOT NULL,
	"source_version" integer NOT NULL,
	CONSTRAINT "memory_sources_memory_id_source_id_pk" PRIMARY KEY("memory_id","source_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" text PRIMARY KEY NOT NULL,
	"peer" text NOT NULL,
	"made" bigint NOT NULL,
	"side" text NOT NULL,
	"body" text NOT NULL,
	"art" text,
	"reply_to" text,
	"voice" integer DEFAULT 0 NOT NULL,
	"batch_id" text,
	"seq" integer DEFAULT 1 NOT NULL,
	"handled_at" bigint,
	"reviewed" integer DEFAULT 0 NOT NULL,
	"image_count" integer DEFAULT 0 NOT NULL,
	"qq_index" text,
	"quoted_ref" text,
	"quoted_text" text,
	"withheld" integer DEFAULT 0 NOT NULL,
	"withdrawn" integer DEFAULT 0 NOT NULL,
	"ordinal" bigserial NOT NULL,
	"platform_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "outgoing_sources" (
	"message_id" text NOT NULL,
	"source_id" text NOT NULL,
	"source_version" integer NOT NULL,
	CONSTRAINT "outgoing_sources_message_id_source_id_pk" PRIMARY KEY("message_id","source_id")
);
--> statement-breakpoint
CREATE TABLE "play_saves" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"updated" bigint NOT NULL,
	"position" jsonb NOT NULL,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "daily_posts" (
	"day" text PRIMARY KEY NOT NULL,
	"resident" text NOT NULL,
	"made" bigint NOT NULL,
	"body" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"sources" jsonb NOT NULL,
	"ordinal" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reply_turns" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"made" bigint NOT NULL,
	"status" text NOT NULL,
	"details" jsonb NOT NULL,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resident" (
	"id" text PRIMARY KEY NOT NULL,
	"state" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"lease" text,
	"lease_until" bigint DEFAULT 0 NOT NULL,
	"budget_day" text DEFAULT '' NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "save_imports" (
	"digest" text PRIMARY KEY NOT NULL,
	"boundary" jsonb NOT NULL,
	"manifest" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"made" bigint NOT NULL,
	"value" text NOT NULL,
	"parent" text,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_editions" (
	"id" text PRIMARY KEY NOT NULL,
	"parent" text,
	"made" bigint NOT NULL,
	"document" jsonb NOT NULL,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sleep_review_budget" (
	"sleep_id" text PRIMARY KEY NOT NULL,
	"calls" integer NOT NULL,
	"tokens" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "life_context_snapshot_parts" (
	"session_id" text NOT NULL,
	"part_no" bigint NOT NULL,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
	"at" bigint NOT NULL,
	"turn_no" integer NOT NULL,
	"attempt_no" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"refs" jsonb NOT NULL,
	"checksum" text NOT NULL,
	CONSTRAINT "life_context_snapshot_parts_session_id_part_no_pk" PRIMARY KEY("session_id","part_no")
);
--> statement-breakpoint
CREATE TABLE "life_context_snapshots" (
	"session_id" text PRIMARY KEY NOT NULL,
	"opened" bigint NOT NULL,
	"ended" bigint NOT NULL,
	"reason" text NOT NULL,
	"last_seq" bigint NOT NULL,
	"request_count" integer NOT NULL,
	"part_count" integer NOT NULL,
	"format_version" integer DEFAULT 1 NOT NULL,
	"coverage" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"checksum" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sources" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "publish_positions" (
	"stream" text PRIMARY KEY NOT NULL,
	"position" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"session_id" text,
	"scope" text NOT NULL,
	"progress" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"token" text,
	"sleep_id" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"object_id" text,
	"input_version" integer,
	"algorithm" text,
	"result" jsonb,
	"created" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_usage" (
	"id" text PRIMARY KEY NOT NULL,
	"made" bigint NOT NULL,
	"task" text NOT NULL,
	"model" text NOT NULL,
	"status" text NOT NULL,
	"elapsed" integer NOT NULL,
	"input" integer,
	"output" integer,
	"cost" text
);
--> statement-breakpoint
CREATE TABLE "whale_changes" (
	"position" bigint PRIMARY KEY NOT NULL,
	"relation" text NOT NULL,
	"key" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "whale_store" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"position" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "one_store" CHECK ("whale_store"."singleton")
);
--> statement-breakpoint
CREATE TABLE "work_steps" (
	"id" text PRIMARY KEY NOT NULL,
	"work" text NOT NULL,
	"made" bigint NOT NULL,
	"body" text NOT NULL,
	"evidence" text,
	"art" text,
	"url" text,
	"level" text,
	"ordinal" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "works" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"made" bigint NOT NULL,
	"updated" bigint NOT NULL,
	"next" text NOT NULL,
	"ordinal" bigserial NOT NULL
);
--> statement-breakpoint
ALTER TABLE "memory_association_sources" ADD CONSTRAINT "memory_association_sources_association_id_memory_associations_id_fk" FOREIGN KEY ("association_id") REFERENCES "public"."memory_associations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_association_sources" ADD CONSTRAINT "memory_association_sources_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_associations" ADD CONSTRAINT "memory_associations_target_memory_id_memories_id_fk" FOREIGN KEY ("target_memory_id") REFERENCES "public"."memories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_images" ADD CONSTRAINT "chat_images_message_messages_id_fk" FOREIGN KEY ("message") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "life_context_sources" ADD CONSTRAINT "life_context_sources_session_id_life_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."life_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "life_context_sources" ADD CONSTRAINT "life_context_sources_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_embeddings" ADD CONSTRAINT "memory_embeddings_memory_id_memories_id_fk" FOREIGN KEY ("memory_id") REFERENCES "public"."memories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "life_context_frames" ADD CONSTRAINT "life_context_frames_session_id_life_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."life_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_review" ADD CONSTRAINT "import_review_memory_id_memories_id_fk" FOREIGN KEY ("memory_id") REFERENCES "public"."memories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "life_log" ADD CONSTRAINT "life_log_session_life_sessions_id_fk" FOREIGN KEY ("session") REFERENCES "public"."life_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "life_passages" ADD CONSTRAINT "life_passages_book_life_bookmarks_id_fk" FOREIGN KEY ("book") REFERENCES "public"."life_bookmarks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_sources" ADD CONSTRAINT "memory_sources_memory_id_memories_id_fk" FOREIGN KEY ("memory_id") REFERENCES "public"."memories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_sources" ADD CONSTRAINT "memory_sources_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outgoing_sources" ADD CONSTRAINT "outgoing_sources_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outgoing_sources" ADD CONSTRAINT "outgoing_sources_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "life_context_snapshot_parts" ADD CONSTRAINT "life_context_snapshot_parts_session_id_life_context_snapshots_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."life_context_snapshots"("session_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "life_context_snapshots" ADD CONSTRAINT "life_context_snapshots_session_id_life_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."life_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_steps" ADD CONSTRAINT "work_steps_work_works_id_fk" FOREIGN KEY ("work") REFERENCES "public"."works"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activities_by_time" ON "activities" USING btree ("made");--> statement-breakpoint
CREATE INDEX "art_jobs_due" ON "art_jobs" USING btree ("state","due");--> statement-breakpoint
CREATE INDEX "association_source_reverse" ON "memory_association_sources" USING btree ("source_id","association_id");--> statement-breakpoint
CREATE UNIQUE INDEX "association_identity" ON "memory_associations" USING btree ("scope","kind","cue_keys","target_memory_id");--> statement-breakpoint
CREATE INDEX "association_cues" ON "memory_associations" USING gin ("cue_keys");--> statement-breakpoint
CREATE UNIQUE INDEX "images_by_message" ON "chat_images" USING btree ("message","quoted","part");--> statement-breakpoint
CREATE INDEX "context_reverse" ON "life_context_sources" USING btree ("source_id","session_id","frame_no");--> statement-breakpoint
CREATE INDEX "frames_by_session" ON "life_context_frames" USING btree ("session_id","frame_no");--> statement-breakpoint
CREATE INDEX "life_unnoticed" ON "life_events" USING btree ("noticed","at");--> statement-breakpoint
CREATE INDEX "life_event_target" ON "life_events" USING btree ("kind","ref","at");--> statement-breakpoint
CREATE INDEX "life_history" ON "life_log" USING btree ("session","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "life_one_awake" ON "life_sessions" USING btree ((1)) WHERE "life_sessions"."ended" IS NULL;--> statement-breakpoint
CREATE INDEX "memory_by_scope" ON "memories" USING btree ("scope","made");--> statement-breakpoint
CREATE INDEX "memory_occurred" ON "memories" USING btree ("scope","occurred_at","id");--> statement-breakpoint
CREATE INDEX "memory_observed" ON "memories" USING btree ("scope","observed_at","id");--> statement-breakpoint
CREATE INDEX "memory_words" ON "memories" USING gin ("search_document");--> statement-breakpoint
CREATE INDEX "memory_due" ON "memories" USING btree ("scope","due") WHERE kind='promise' AND resolved=0 AND hidden=0;--> statement-breakpoint
CREATE INDEX "memory_topic" ON "memories" USING btree ("scope","kind","topic","made");--> statement-breakpoint
CREATE INDEX "rules_by_scope" ON "memory_rules" USING btree ("scope","topic");--> statement-breakpoint
CREATE INDEX "memory_source_reverse" ON "memory_sources" USING btree ("source_id","memory_id");--> statement-breakpoint
CREATE INDEX "peer_messages" ON "messages" USING btree ("peer","made");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_reply_part" ON "messages" USING btree ("reply_to","seq");--> statement-breakpoint
CREATE INDEX "messages_unread" ON "messages" USING btree ("side","handled_at","peer","made");--> statement-breakpoint
CREATE INDEX "messages_batch" ON "messages" USING btree ("batch_id","seq");--> statement-breakpoint
CREATE INDEX "messages_qq_index" ON "messages" USING btree ("peer","qq_index");--> statement-breakpoint
CREATE INDEX "outgoing_reverse" ON "outgoing_sources" USING btree ("source_id","message_id");--> statement-breakpoint
CREATE INDEX "turns_by_time" ON "reply_turns" USING btree ("made");--> statement-breakpoint
CREATE INDEX "version_by_name" ON "agent_versions" USING btree ("name","made");--> statement-breakpoint
CREATE INDEX "memory_task_queue" ON "memory_tasks" USING btree ("kind","status","lease_until","created");--> statement-breakpoint
CREATE INDEX "task_by_object" ON "memory_tasks" USING btree ("object_id","input_version","algorithm");--> statement-breakpoint
CREATE INDEX "usage_by_time" ON "model_usage" USING btree ("made","task");--> statement-breakpoint
CREATE INDEX "steps_by_work" ON "work_steps" USING btree ("work","made");--> statement-breakpoint
CREATE INDEX "works_by_scope" ON "works" USING btree ("scope","updated");