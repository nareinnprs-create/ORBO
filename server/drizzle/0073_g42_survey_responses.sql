CREATE TABLE "survey_responses" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"category" text NOT NULL,
	"subject_id" text,
	"score" integer,
	"vote" text,
	"text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "survey_responses_score_check" CHECK ("survey_responses"."score" IS NULL OR ("survey_responses"."score" >= 1 AND "survey_responses"."score" <= 5)),
	CONSTRAINT "survey_responses_vote_check" CHECK ("survey_responses"."vote" IS NULL OR "survey_responses"."vote" IN ('up', 'down'))
);
--> statement-breakpoint
ALTER TABLE "survey_responses" ADD CONSTRAINT "survey_responses_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "survey_responses_owner_category_idx" ON "survey_responses" USING btree ("owner_user_id","category","created_at");