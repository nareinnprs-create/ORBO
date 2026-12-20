-- G23-G28 parity: cloud sync producer kind on the unified task ledger, and the SCM repo allowlist
-- re-declared for databases migrated before the allowlist was added to the schema. The send ledger
-- kinds, first-party send actions, per-server MCP options and OAuth attempts are already in the
-- 0069/0071 snapshots.

ALTER TABLE "tasks" DROP CONSTRAINT IF EXISTS "tasks_producer_kind_check";--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_producer_kind_check" CHECK ("tasks"."producer_kind" IN ('routine', 'proactive', 'finance', 'monitor', 'research', 'goal', 'subagent', 'worktree', 'cloud_sync'));--> statement-breakpoint


