CREATE TABLE "page_reviews" (
	"thread_id" text NOT NULL,
	"tool_call_id" text NOT NULL,
	"page_id" text NOT NULL,
	"space_id" text NOT NULL,
	"draft" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_reviews_thread_id_tool_call_id_pk" PRIMARY KEY("thread_id","tool_call_id")
);
--> statement-breakpoint
ALTER TABLE "page_reviews" ADD CONSTRAINT "page_reviews_thread_id_threads_thread_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("thread_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_reviews" ADD CONSTRAINT "page_reviews_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "page_reviews_page_idx" ON "page_reviews" USING btree ("page_id");