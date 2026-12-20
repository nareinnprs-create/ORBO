CREATE TABLE "mcp_oauth_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"user_id" text NOT NULL,
	"sealed_verifier" text NOT NULL,
	"return_to" text,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_context" (
	"user_id" text PRIMARY KEY NOT NULL,
	"platform" text NOT NULL,
	"context" jsonb NOT NULL,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bot_send_actions" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"provider_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"scheduled_for" timestamp with time zone,
	"summary" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_send_actions_kind_check" CHECK ("bot_send_actions"."kind" IN ('phone_call', 'imessage', 'gmail', 'outlook', 'slack_schedule')),
	CONSTRAINT "bot_send_actions_status_check" CHECK ("bot_send_actions"."status" IN ('pending', 'sent', 'scheduled', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "agent_interjections" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"run_id" text NOT NULL,
	"text" text NOT NULL,
	"kind" text DEFAULT 'queue' NOT NULL,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_interjections_kind_check" CHECK ("agent_interjections"."kind" IN ('queue', 'interject'))
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"channel_id" text,
	"thread_id" text,
	"slot" integer NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "agent_runs_status_check" CHECK ("agent_runs"."status" IN ('queued', 'running', 'completed', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "agent_worktrees" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"repository" text NOT NULL,
	"base_ref" text NOT NULL,
	"branch" text NOT NULL,
	"worktree_path" text NOT NULL,
	"host" text NOT NULL,
	"host_url" text,
	"status" text DEFAULT 'active' NOT NULL,
	"session_id" text NOT NULL,
	"thread_id" text,
	"result" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_worktrees_host_check" CHECK ("agent_worktrees"."host" IN ('local', 'remote', 'cloud')),
	CONSTRAINT "agent_worktrees_status_check" CHECK ("agent_worktrees"."status" IN ('active', 'completed', 'failed', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "context_compactions" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"channel_id" text,
	"summary" text NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	"tokens_before" integer DEFAULT 0 NOT NULL,
	"tokens_after" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_route_usage" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"task_class" text NOT NULL,
	"run_id" text,
	"model" text NOT NULL,
	"cost_micros" integer DEFAULT 0 NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_routes" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text,
	"task_class" text NOT NULL,
	"chain" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cost_limit_micros" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_routes_class_check" CHECK ("model_routes"."task_class" IN ('default', 'cua', 'automation', 'fast', 'local'))
);
--> statement-breakpoint
CREATE TABLE "plan_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"task_id" text,
	"mode" text NOT NULL,
	"condition" text,
	"status" text DEFAULT 'open' NOT NULL,
	"iterations" integer DEFAULT 0 NOT NULL,
	"transcript" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"verdict" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plan_runs_mode_check" CHECK ("plan_runs"."mode" IN ('plan', 'goal')),
	CONSTRAINT "plan_runs_status_check" CHECK ("plan_runs"."status" IN ('open', 'running', 'satisfied', 'unsatisfied', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "run_traces" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"run_id" text NOT NULL,
	"thread_id" text,
	"agent_id" text,
	"kind" text NOT NULL,
	"seq" integer NOT NULL,
	"event" jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "subagent_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"subagent_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"direction" text NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subagent_messages_direction_check" CHECK ("subagent_messages"."direction" IN ('in', 'out'))
);
--> statement-breakpoint
CREATE TABLE "subagents" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"parent_id" text,
	"agent_id" text NOT NULL,
	"channel_id" text,
	"thread_id" text NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"budget" integer DEFAULT 3 NOT NULL,
	"transcript" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"result" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subagents_status_check" CHECK ("subagents"."status" IN ('queued', 'running', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "workflows" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" text NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"skill_slug" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflows_kind_check" CHECK ("workflows"."kind" IN ('workflow', 'hook'))
);
--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_producer_kind_check";--> statement-breakpoint
ALTER TABLE "bot_sends" DROP CONSTRAINT "bot_sends_kind_check";--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN "custom_instructions" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN "retry_policy" jsonb;--> statement-breakpoint
ALTER TABLE "personal_memories" ADD COLUMN "evidence_count" integer;--> statement-breakpoint
ALTER TABLE "personal_memories" ADD COLUMN "last_reinforced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "personal_memories" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_oauth_attempts" ADD CONSTRAINT "mcp_oauth_attempts_server_id_mcp_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."mcp_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_oauth_attempts" ADD CONSTRAINT "mcp_oauth_attempts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_context" ADD CONSTRAINT "workspace_context_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_send_actions" ADD CONSTRAINT "bot_send_actions_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_send_actions" ADD CONSTRAINT "bot_send_actions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_interjections" ADD CONSTRAINT "agent_interjections_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_interjections" ADD CONSTRAINT "agent_interjections_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_worktrees" ADD CONSTRAINT "agent_worktrees_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "context_compactions" ADD CONSTRAINT "context_compactions_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_route_usage" ADD CONSTRAINT "model_route_usage_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_routes" ADD CONSTRAINT "model_routes_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_runs" ADD CONSTRAINT "plan_runs_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_runs" ADD CONSTRAINT "plan_runs_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_traces" ADD CONSTRAINT "run_traces_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subagent_messages" ADD CONSTRAINT "subagent_messages_subagent_id_subagents_id_fk" FOREIGN KEY ("subagent_id") REFERENCES "public"."subagents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subagent_messages" ADD CONSTRAINT "subagent_messages_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subagents" ADD CONSTRAINT "subagents_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_oauth_attempts_server_user_idx" ON "mcp_oauth_attempts" USING btree ("server_id","user_id");--> statement-breakpoint
CREATE INDEX "bot_send_actions_owner_kind_idx" ON "bot_send_actions" USING btree ("owner_user_id","kind","created_at");--> statement-breakpoint
CREATE INDEX "agent_interjections_run_idx" ON "agent_interjections" USING btree ("run_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_runs_owner_status_idx" ON "agent_runs" USING btree ("owner_user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_owner_slot_running_idx" ON "agent_runs" USING btree ("owner_user_id","slot") WHERE "agent_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "agent_worktrees_owner_idx" ON "agent_worktrees" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_worktrees_session_idx" ON "agent_worktrees" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "context_compactions_thread_idx" ON "context_compactions" USING btree ("thread_id","created_at");--> statement-breakpoint
CREATE INDEX "context_compactions_owner_idx" ON "context_compactions" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX "model_route_usage_owner_idx" ON "model_route_usage" USING btree ("owner_user_id","at");--> statement-breakpoint
CREATE INDEX "model_routes_owner_class_idx" ON "model_routes" USING btree ("owner_user_id","task_class");--> statement-breakpoint
CREATE INDEX "plan_runs_owner_idx" ON "plan_runs" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX "plan_runs_task_idx" ON "plan_runs" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "run_traces_run_idx" ON "run_traces" USING btree ("run_id","seq");--> statement-breakpoint
CREATE INDEX "run_traces_owner_idx" ON "run_traces" USING btree ("owner_user_id","at");--> statement-breakpoint
CREATE INDEX "subagent_messages_subagent_idx" ON "subagent_messages" USING btree ("subagent_id","created_at");--> statement-breakpoint
CREATE INDEX "subagents_owner_idx" ON "subagents" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX "subagents_parent_idx" ON "subagents" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "subagents_thread_idx" ON "subagents" USING btree ("thread_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_slug_key" ON "workflows" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "workflows_owner_idx" ON "workflows" USING btree ("owner_user_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "personal_memories_mined_digest_idx" ON "personal_memories" USING btree ("owner_user_id","import_digest") WHERE "personal_memories"."formed_by" = 'mining';--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_producer_kind_check" CHECK ("tasks"."producer_kind" IN ('routine', 'proactive', 'finance', 'monitor', 'research', 'goal', 'subagent', 'worktree'));--> statement-breakpoint
ALTER TABLE "bot_sends" ADD CONSTRAINT "bot_sends_kind_check" CHECK ("bot_sends"."kind" IN ('email', 'slack', 'phone', 'imessage', 'gmail', 'outlook'));