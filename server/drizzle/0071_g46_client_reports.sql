CREATE TABLE "computer_parity" (
	"bot_id" text PRIMARY KEY NOT NULL,
	"tunnel" boolean DEFAULT true NOT NULL,
	"forever" boolean DEFAULT false NOT NULL,
	"local_use" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cua_model_config" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text,
	"chain" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cost_limit_micros" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "local_computer_use" (
	"owner_user_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"enabled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "remote_browser_sessions" (
	"bot_id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"transport" text DEFAULT 'screencast' NOT NULL,
	"viewport" jsonb DEFAULT '{"width":1280,"height":800}'::jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_logins" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"origin" text NOT NULL,
	"username" text NOT NULL,
	"encrypted_password" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "client_reports" (
	"id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"kind" text NOT NULL,
	"message" text NOT NULL,
	"stack" text,
	"client" text,
	"platform" text,
	"breadcrumbs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scm_repo_allowlist" (
	"id" text PRIMARY KEY NOT NULL,
	"forge" text NOT NULL,
	"pattern" text NOT NULL,
	"allow_writes" boolean DEFAULT false NOT NULL,
	"added_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scm_repo_allowlist_forge_check" CHECK ("scm_repo_allowlist"."forge" IN ('github', 'gitlab', 'bitbucket', 'bitbucket-server', 'gitea'))
);
--> statement-breakpoint
CREATE TABLE "automation_health" (
	"routine_id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"model_class" text DEFAULT 'automation' NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"total_failures" integer DEFAULT 0 NOT NULL,
	"total_succeeded" integer DEFAULT 0 NOT NULL,
	"backoff_minutes" integer DEFAULT 0 NOT NULL,
	"fatigued_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "imessage_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"handle" text NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'sent' NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "imessage_messages_status_check" CHECK ("imessage_messages"."status" IN ('sent', 'failed', 'unavailable'))
);
--> statement-breakpoint
CREATE TABLE "phone_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"target" text NOT NULL,
	"provider_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"summary" text,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "phone_calls_status_check" CHECK ("phone_calls"."status" IN ('queued', 'ringing', 'in-progress', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "speech_audio" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"provider" text NOT NULL,
	"voice" text NOT NULL,
	"mime_type" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_producer_kind_check";--> statement-breakpoint
ALTER TABLE "approval_preferences" ADD COLUMN "send_sample_rate" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "cua_model_config" ADD CONSTRAINT "cua_model_config_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_computer_use" ADD CONSTRAINT "local_computer_use_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "remote_browser_sessions" ADD CONSTRAINT "remote_browser_sessions_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_logins" ADD CONSTRAINT "site_logins_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_reports" ADD CONSTRAINT "client_reports_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_health" ADD CONSTRAINT "automation_health_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "imessage_messages" ADD CONSTRAINT "imessage_messages_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "speech_audio" ADD CONSTRAINT "speech_audio_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "remote_browser_sessions_owner_idx" ON "remote_browser_sessions" USING btree ("owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "site_logins_owner_origin_username_idx" ON "site_logins" USING btree ("owner_user_id","origin","username");--> statement-breakpoint
CREATE INDEX "site_logins_owner_origin_idx" ON "site_logins" USING btree ("owner_user_id","origin");--> statement-breakpoint
CREATE UNIQUE INDEX "client_reports_owner_report_idx" ON "client_reports" USING btree ("owner_user_id","id");--> statement-breakpoint
CREATE INDEX "client_reports_owner_accepted_idx" ON "client_reports" USING btree ("owner_user_id","accepted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "scm_repo_allowlist_forge_pattern_key" ON "scm_repo_allowlist" USING btree ("forge","pattern");--> statement-breakpoint
CREATE INDEX "automation_health_owner_idx" ON "automation_health" USING btree ("owner_user_id","updated_at");--> statement-breakpoint
CREATE INDEX "automation_health_failures_idx" ON "automation_health" USING btree ("consecutive_failures");--> statement-breakpoint
CREATE INDEX "imessage_messages_owner_idx" ON "imessage_messages" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX "phone_calls_owner_idx" ON "phone_calls" USING btree ("owner_user_id","started_at");--> statement-breakpoint
CREATE INDEX "speech_audio_owner_idx" ON "speech_audio" USING btree ("owner_user_id","created_at");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_producer_kind_check" CHECK ("tasks"."producer_kind" IN ('routine', 'proactive', 'finance', 'monitor', 'research', 'goal', 'subagent', 'worktree', 'cloud_sync'));--> statement-breakpoint
ALTER TABLE "approval_preferences" ADD CONSTRAINT "approval_preferences_send_sample_rate_check" CHECK ("approval_preferences"."send_sample_rate" >= 0);