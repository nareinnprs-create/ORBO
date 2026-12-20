CREATE INDEX IF NOT EXISTS "plan_runs_owner_idx" ON "plan_runs" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "plan_runs_task_idx" ON "plan_runs" USING btree ("task_id");--> statement-breakpoint
ALTER TABLE "plan_runs" ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'api' NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_runs" ADD COLUMN IF NOT EXISTS "routine_id" text;--> statement-breakpoint
ALTER TABLE "plan_runs" DROP CONSTRAINT IF EXISTS "plan_runs_source_check";--> statement-breakpoint
ALTER TABLE "plan_runs" ADD CONSTRAINT "plan_runs_source_check" CHECK ("plan_runs"."source" IN ('chat', 'routine', 'api'));--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subagents_owner_idx" ON "subagents" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subagents_parent_idx" ON "subagents" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subagents_thread_idx" ON "subagents" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subagent_messages_subagent_idx" ON "subagent_messages" USING btree ("subagent_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_worktrees_owner_idx" ON "agent_worktrees" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_worktrees_session_idx" ON "agent_worktrees" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_owner_status_idx" ON "agent_runs" USING btree ("owner_user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_runs_owner_slot_running_idx" ON "agent_runs" USING btree ("owner_user_id","slot") WHERE "agent_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_interjections_run_idx" ON "agent_interjections" USING btree ("run_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "context_compactions_thread_idx" ON "context_compactions" USING btree ("thread_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "context_compactions_owner_idx" ON "context_compactions" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_routes_owner_class_idx" ON "model_routes" USING btree ("owner_user_id","task_class");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_route_usage_owner_idx" ON "model_route_usage" USING btree ("owner_user_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workflows_slug_key" ON "workflows" USING btree ("slug");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflows_owner_idx" ON "workflows" USING btree ("owner_user_id","kind");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "run_traces_run_idx" ON "run_traces" USING btree ("run_id","seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "run_traces_owner_idx" ON "run_traces" USING btree ("owner_user_id","at");--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT IF EXISTS "tasks_producer_kind_check";--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_producer_kind_check" CHECK ("tasks"."producer_kind" IN ('routine', 'proactive', 'finance', 'monitor', 'research', 'goal', 'subagent', 'worktree'));--> statement-breakpoint
ALTER TABLE "proactive_nudges" ADD COLUMN IF NOT EXISTS "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
DROP INDEX IF EXISTS "proactive_nudges_suggestion_idx";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "proactive_nudges_suggestion_version_idx" ON "proactive_nudges" USING btree ("suggestion_id","version");--> statement-breakpoint
ALTER TABLE "proactive_nudges" DROP CONSTRAINT IF EXISTS "proactive_nudges_version_check";--> statement-breakpoint
ALTER TABLE "proactive_nudges" ADD CONSTRAINT "proactive_nudges_version_check" CHECK ("proactive_nudges"."version" >= 1);--> statement-breakpoint
ALTER TABLE "proactive_suggestions" ADD COLUMN IF NOT EXISTS "snooze_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "proactive_suggestions" ADD COLUMN IF NOT EXISTS "snoozed_until" timestamp with time zone;
