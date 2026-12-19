ALTER TABLE "approval_requests" ADD COLUMN "approval_kind" text DEFAULT 'tool' NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN "connector_ref" text;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_kind_check" CHECK ("approval_requests"."approval_kind" IN ('tool', 'mcp', 'action'));--> statement-breakpoint
CREATE TABLE "evidence_bundles" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"thread_id" text,
	"title" text NOT NULL,
	"caption" text,
	"summary" text NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "evidence_bundles" ADD CONSTRAINT "evidence_bundles_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_bundles" ADD CONSTRAINT "evidence_bundles_bot_id_agents_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "evidence_bundles_owner_bot_idx" ON "evidence_bundles" USING btree ("owner_user_id","bot_id","created_at");
