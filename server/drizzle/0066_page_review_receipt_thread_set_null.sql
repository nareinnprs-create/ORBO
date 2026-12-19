ALTER TABLE "page_reviews" DROP CONSTRAINT "page_reviews_thread_id_threads_thread_id_fk";--> statement-breakpoint
ALTER TABLE "page_reviews" DROP CONSTRAINT "page_reviews_thread_id_tool_call_id_pk";--> statement-breakpoint
ALTER TABLE "page_reviews" ALTER COLUMN "thread_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "page_reviews" ADD CONSTRAINT "page_reviews_tool_call_id_pk" PRIMARY KEY("tool_call_id");--> statement-breakpoint
ALTER TABLE "page_reviews" ADD CONSTRAINT "page_reviews_thread_id_threads_thread_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("thread_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "page_reviews_thread_idx" ON "page_reviews" USING btree ("thread_id");
