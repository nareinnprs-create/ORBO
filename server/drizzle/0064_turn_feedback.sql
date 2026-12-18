CREATE TABLE "turn_feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"message_id" text NOT NULL,
	"agent_id" text,
	"thread_id" text,
	"vote" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "turn_feedback_vote_check" CHECK ("turn_feedback"."vote" IN ('up', 'down'))
);
--> statement-breakpoint
ALTER TABLE "turn_feedback" ADD CONSTRAINT "turn_feedback_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "turn_feedback_owner_message_idx" ON "turn_feedback" USING btree ("owner_user_id","message_id");--> statement-breakpoint
CREATE INDEX "turn_feedback_owner_idx" ON "turn_feedback" USING btree ("owner_user_id","created_at");