import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./core";
import { jsonb } from "./json";
import { tasks } from "./work";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/** Verdict shape stored on a goal-condition run. */
type GoalVerdict = { satisfied: boolean; reason: string };
/** One line of a goal-condition or subagent transcript. */
type GoalTranscriptMessage = { role: "user" | "assistant"; text: string };
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

/**
 * A `jsonb` column whose values are lists or scalars, not only objects.
 *
 * The shared `jsonb` helper is typed to objects; these columns hold transcripts, chains and
 * verdicts, so they get the same straight-through driver with a wider type.
 */
const jsonAny = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (value) => value,
});

/**
 * G1 — plan mode and goal-condition runs.
 *
 * One row per mode a person switched on for a task: `/plan` (the Bot plans before acting) and
 * `/goal` (an LLM judge evaluates the transcript against the stated condition until satisfied).
 * A goal-condition run persists on the task ledger through `taskId`, so the evaluation loop is
 * readable as a Work item like every other producer.
 */
/**
 * G31 - automation health: fatigue and backoff for headless routine runs, one row per routine.
 *
 * Written by the routine runner (the fatigue rule) and the routine sweep (the backoff decision),
 * so an operator can see which automations are wobbling before they switch themselves off, and so
 * a failing routine waits longer between attempts instead of hammering a dead integration. The
 * metrics are read through `/api/automations/metrics` and emitted to the metrics registry.
 */
export const automationHealth = pgTable(
  "automation_health",
  {
    /** One row per routine; a routine has one automation health record. */
    routineId: text("routine_id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    /** The model class routine runs are routed under (G31): always `automation`. */
    modelClass: text("model_class").notNull().default("automation"),
    /** Consecutive failed firings, the number the fatigue rule compares against its limit. */
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    /** Total failures ever recorded, for the fatigue metric. */
    totalFailures: integer("total_failures").notNull().default(0),
    /** Total firings that succeeded, for the success-rate metric. */
    totalSucceeded: integer("total_succeeded").notNull().default(0),
    /** Current backoff delay in minutes applied before the next firing; 0 means no backoff. */
    backoffMinutes: integer("backoff_minutes").notNull().default(0),
    /** How many times the fatigue rule has switched this routine off. */
    fatiguedAt: timestamp("fatigued_at", { withTimezone: true }),
    lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("automation_health_owner_idx").on(table.ownerUserId, table.updatedAt),
    index("automation_health_failures_idx").on(table.consecutiveFailures),
  ],
);

export const planRuns = pgTable(
  "plan_runs",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The task ledger row the goal-condition run is recorded on. Null for a plain `/plan`. */
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    mode: text("mode").$type<"plan" | "goal">().notNull(),
    condition: text("condition"),
    status: text("status")
      .$type<"open" | "running" | "satisfied" | "unsatisfied" | "failed">()
      .notNull()
      .default("open"),
    iterations: integer("iterations").notNull().default(0),
    transcript: jsonAny("transcript")
      .$type<GoalTranscriptMessage[]>()
      .notNull()
      .default([]),
    verdict: jsonAny("verdict").$type<GoalVerdict | null>(),
    /** G30: how a goal run was started — typed as `/goal` in chat or from the routines page. */
    source: text("source")
      .$type<"chat" | "routine" | "api">()
      .notNull()
      .default("api"),
    /** G30: the routine row a scheduled `/goal` loop was attached to, when one was. */
    routineId: text("routine_id"),
    /** G1: the chat thread a chat-started `/plan` applies plan mode to. */
    threadId: text("thread_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("plan_runs_owner_idx").on(table.ownerUserId, table.createdAt),
    index("plan_runs_task_idx").on(table.taskId),
    index("plan_runs_thread_idx").on(table.ownerUserId, table.threadId),
    check("plan_runs_mode_check", sql`${table.mode} IN ('plan', 'goal')`),
    check(
      "plan_runs_status_check",
      sql`${table.status} IN ('open', 'running', 'satisfied', 'unsatisfied', 'failed')`,
    ),
    check(
      "plan_runs_source_check",
      sql`${table.source} IN ('chat', 'routine', 'api')`,
    ),
  ],
);

/**
 * G2 — subagents: parallel delegation with per-subagent transcripts and a delegation budget.
 *
 * A subagent is a child run owned by the parent's owner. `parentId` is the parent subagent (null at
 * the top level) so a tree can be read back, and `budget` is the maximum number of children the
 * parent may spawn. Messages between parent and child are rows in `subagent_messages`.
 */
export const subagents = pgTable(
  "subagents",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    parentId: text("parent_id"),
    agentId: text("agent_id").notNull(),
    /** The conversation the delegation belongs to; per-subagent threads derive from it. */
    channelId: text("channel_id"),
    threadId: text("thread_id").notNull(),
    title: text("title").notNull(),
    status: text("status")
      .$type<"queued" | "running" | "completed" | "failed">()
      .notNull()
      .default("queued"),
    budget: integer("budget").notNull().default(3),
    transcript: jsonAny("transcript")
      .$type<{ role: "user" | "assistant"; text: string }[]>()
      .notNull()
      .default([]),
    result: text("result"),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("subagents_owner_idx").on(table.ownerUserId, table.createdAt),
    index("subagents_parent_idx").on(table.parentId),
    index("subagents_thread_idx").on(table.threadId),
    check(
      "subagents_status_check",
      sql`${table.status} IN ('queued', 'running', 'completed', 'failed')`,
    ),
  ],
);

/** G2 — one message a parent and a subagent exchange, or an interjection into a running one. */
export const subagentMessages = pgTable(
  "subagent_messages",
  {
    id: text("id").primaryKey(),
    subagentId: text("subagent_id")
      .notNull()
      .references(() => subagents.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    direction: text("direction").$type<"in" | "out">().notNull(),
    text: text("text").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("subagent_messages_subagent_idx").on(
      table.subagentId,
      table.createdAt,
    ),
    check(
      "subagent_messages_direction_check",
      sql`${table.direction} IN ('in', 'out')`,
    ),
  ],
);

/**
 * G3 — cloud/background coding runs, each isolated in a fresh git worktree.
 *
 * The worktree path and branch are kept so a resumed run (by id) can find its checkout and a person
 * can inspect or clean it up. `host` selects where the run executes: the local worktree, a remote
 * agent host, or a cloud runner.
 */
export const agentWorktrees = pgTable(
  "agent_worktrees",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    repository: text("repository").notNull(),
    baseRef: text("base_ref").notNull(),
    branch: text("branch").notNull(),
    worktreePath: text("worktree_path").notNull(),
    host: text("host").$type<"local" | "remote" | "cloud">().notNull(),
    hostUrl: text("host_url"),
    status: text("status")
      .$type<"active" | "completed" | "failed" | "removed">()
      .notNull()
      .default("active"),
    sessionId: text("session_id").notNull(),
    threadId: text("thread_id"),
    result: jsonb("result"),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("agent_worktrees_owner_idx").on(table.ownerUserId, table.createdAt),
    uniqueIndex("agent_worktrees_session_idx").on(table.sessionId),
    check(
      "agent_worktrees_host_check",
      sql`${table.host} IN ('local', 'remote', 'cloud')`,
    ),
    check(
      "agent_worktrees_status_check",
      sql`${table.status} IN ('active', 'completed', 'failed', 'removed')`,
    ),
  ],
);

/**
 * G4 — multi-agent dashboard concurrency and interjections.
 *
 * `agent_runs` is the live view the manager dashboard reads: one row per running agent, with the
 * concurrency cap applied by the server on insert (`slot` is unique per owner while running).
 * Interjections and queued messages land in `agent_interjections`, delivered in order once the run
 * reaches a step boundary.
 */
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    channelId: text("channel_id"),
    threadId: text("thread_id"),
    /** The owner-scoped slot this run holds; unique per owner so the cap is enforced in SQL. */
    slot: integer("slot").notNull(),
    status: text("status")
      .$type<"queued" | "running" | "completed" | "failed" | "cancelled">()
      .notNull()
      .default("running"),
    summary: text("summary").notNull().default(""),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("agent_runs_owner_status_idx").on(table.ownerUserId, table.status),
    uniqueIndex("agent_runs_owner_slot_running_idx")
      .on(table.ownerUserId, table.slot)
      .where(sql`${table.status} = 'running'`),
    check(
      "agent_runs_status_check",
      sql`${table.status} IN ('queued', 'running', 'completed', 'failed', 'cancelled')`,
    ),
  ],
);

export const agentInterjections = pgTable(
  "agent_interjections",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    kind: text("kind")
      .$type<"queue" | "interject">()
      .notNull()
      .default("queue"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    index("agent_interjections_run_idx").on(table.runId, table.createdAt),
    check(
      "agent_interjections_kind_check",
      sql`${table.kind} IN ('queue', 'interject')`,
    ),
  ],
);

/**
 * G4 — `/compact` context compaction snapshots.
 *
 * A compaction replaces a thread's context with a summary. The snapshot keeps what was summarised
 * and the resulting summary so the next turn (and a trace replay) can see both.
 */
export const contextCompactions = pgTable(
  "context_compactions",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    threadId: text("thread_id").notNull(),
    channelId: text("channel_id"),
    summary: text("summary").notNull(),
    messageCount: integer("message_count").notNull().default(0),
    tokensBefore: integer("tokens_before").notNull().default(0),
    tokensAfter: integer("tokens_after").notNull().default(0),
    createdAt: createdAt(),
  },
  (table) => [
    index("context_compactions_thread_idx").on(table.threadId, table.createdAt),
    index("context_compactions_owner_idx").on(
      table.ownerUserId,
      table.createdAt,
    ),
  ],
);

/**
 * G5 — model routing: per-task model classes, fallback chains and cost limits.
 *
 * A route maps a task class to an ordered chain of `provider/model` candidates and an optional
 * per-run cost ceiling in micro-dollars. `ownerUserId` null is the deployment default; a person's
 * own row overrides it. Cost usage is accumulated in `model_route_usage`.
 */
export const modelRoutes = pgTable(
  "model_routes",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    taskClass: text("task_class")
      .$type<"default" | "cua" | "automation" | "fast" | "local">()
      .notNull(),
    /** Ordered candidates; the first healthy one is used. Each entry is `provider/model`. */
    chain: jsonAny("chain").$type<string[]>().notNull().default([]),
    /** Per-run ceiling in micro-dollars (1e-6 USD). Null means no ceiling. */
    costLimitMicros: integer("cost_limit_micros"),
    updatedAt: updatedAt(),
    createdAt: createdAt(),
  },
  (table) => [
    index("model_routes_owner_class_idx").on(
      table.ownerUserId,
      table.taskClass,
    ),
    check(
      "model_routes_class_check",
      sql`${table.taskClass} IN ('default', 'cua', 'automation', 'fast', 'local')`,
    ),
  ],
);

export const modelRouteUsage = pgTable(
  "model_route_usage",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    taskClass: text("task_class").notNull(),
    runId: text("run_id"),
    model: text("model").notNull(),
    costMicros: integer("cost_micros").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("model_route_usage_owner_idx").on(table.ownerUserId, table.at),
  ],
);

/**
 * G6 — workflows and hooks, reusing the skills store for their definitions.
 *
 * A workflow is a named, ordered list of steps; a hook is a condition + action that fires around
 * a run with a timeout. `definition` holds the parsed shape (steps or trigger/action/timeout) and
 * `skillSlug` points at the backing skill row when one exists.
 */
export const workflows = pgTable(
  "workflows",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    /** `workflow` or `hook`. */
    kind: text("kind").$type<"workflow" | "hook">().notNull(),
    definition: jsonAny("definition")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    skillSlug: text("skill_slug"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("workflows_slug_key").on(table.slug),
    index("workflows_owner_idx").on(table.ownerUserId, table.kind),
    check("workflows_kind_check", sql`${table.kind} IN ('workflow', 'hook')`),
  ],
);

/**
 * G8 — structured run traces for replay.
 *
 * Every `/debug` instrumented run writes an ordered event stream here (agent step, tool call,
 * handoff, subagent, model route, compaction, interjection). `taskEvents` and the audit trail stay
 * the canonical sources; this table is the compact, replayable projection the trace viewer reads.
 */
export const runTraces = pgTable(
  "run_traces",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    threadId: text("thread_id"),
    agentId: text("agent_id"),
    kind: text("kind").notNull(),
    seq: integer("seq").notNull(),
    event: jsonb("event").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("run_traces_run_idx").on(table.runId, table.seq),
    index("run_traces_owner_idx").on(table.ownerUserId, table.at),
  ],
);

/**
 * G32 - a spoken reply (TTS): the text that was spoken and the audio the provider returned.
 *
 * The audio bytes live in `bytea` like attachments and are fetched through
 * `GET /api/tts/speech/:id`; `provider` and `voice` are kept so a deployment can tell which
 * voice said it. One row per speech request; identical text is not deduplicated because the
 * voice setting may have changed between two requests.
 */
export const speechAudio = pgTable(
  "speech_audio",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    voice: text("voice").notNull(),
    mimeType: text("mime_type").notNull(),
    bytes: bytea("bytes").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("speech_audio_owner_idx").on(table.ownerUserId, table.createdAt),
  ],
);

/**
 * G32 - phone voice: one outbound Twilio call (realtime bridge) and its outcome.
 *
 * `target` is the E.164 number dialled, `status` mirrors Twilio's call status at the last
 * update (`queued`, `ringing`, `in-progress`, `completed`, `failed`), and `providerId` is the
 * Twilio CallSid. `summary` is the short outcome sentence; the transcript is not duplicated here.
 */
export const phoneCalls = pgTable(
  "phone_calls",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    target: text("target").notNull(),
    providerId: text("provider_id"),
    status: text("status")
      .$type<"queued" | "ringing" | "in-progress" | "completed" | "failed">()
      .notNull()
      .default("queued"),
    summary: text("summary"),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("phone_calls_owner_idx").on(table.ownerUserId, table.startedAt),
    check(
      "phone_calls_status_check",
      sql`${table.status} IN ('queued', 'ringing', 'in-progress', 'completed', 'failed')`,
    ),
  ],
);

/**
 * G36 - iMessage / Messages surface: outbound messages sent through the desktop's macOS bridge.
 *
 * The desktop shell (macOS only) runs the AppleScript hook; this table records what was sent
 * from which Bot to which handle, and what the hook answered, so a deployment without macOS can
 * still show the history and a guard can refuse new sends as unavailable.
 */
export const imessageMessages = pgTable(
  "imessage_messages",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    handle: text("handle").notNull(),
    text: text("text").notNull(),
    status: text("status")
      .$type<"sent" | "failed" | "unavailable">()
      .notNull()
      .default("sent"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (table) => [
    index("imessage_messages_owner_idx").on(table.ownerUserId, table.createdAt),
    check(
      "imessage_messages_status_check",
      sql`${table.status} IN ('sent', 'failed', 'unavailable')`,
    ),
  ],
);
