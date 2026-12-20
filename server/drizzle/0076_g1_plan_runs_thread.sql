ALTER TABLE "plan_runs" ADD COLUMN "thread_id" text;
--> statement-breakpoint
CREATE INDEX "plan_runs_thread_idx" ON "plan_runs" USING btree ("owner_user_id","thread_id");
