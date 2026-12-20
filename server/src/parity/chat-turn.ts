/**
 * G1/G30 — the chat-side `/` command seam.
 *
 * A person's message that starts with `/goal <condition>` starts a goal-condition loop instead of
 * an ordinary turn; `/plan` (no argument) switches plan mode on for the conversation by opening a
 * `plan_runs` row with `source = "chat"`. Everything else is an ordinary turn or a skill
 * invocation (`plugins/invocation-turn.ts`) and is left alone.
 *
 * The composition lives here rather than in `index.ts` so it is testable without a booted server:
 * `index.ts` hands the loop runner and the turn runner in, and the plan store is built from the
 * database by `buildParity`.
 */
import {
  exceedsCostLimit,
  ModelRouteRefusedError,
  type ModelRouteStore,
  type ResolvedRoute,
  resolveRoute,
  type TaskClass,
} from "./models";
import {
  type GoalLoopDeps,
  type GoalLoopResult,
  MAX_GOAL_CONDITION,
  type PlanRunRecord,
  type PlanStore,
  runGoalLoop,
} from "./plan";

/** A `/goal <condition>` chat message, or null when the text is something else. */
export function parseGoalCommand(text: string): string | null {
  const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const condition = (match[1] ?? "").trim();
  return condition ? condition.slice(0, MAX_GOAL_CONDITION) : null;
}

/** A bare `/plan` chat message; null for anything else (`/plan something` is not a mode switch). */
export function parsePlanCommand(text: string): boolean {
  return /^\/plan\s*$/.test(text.trim());
}

export type GoalChatOutcome =
  | { kind: "not-goal" }
  | { kind: "empty" }
  | { kind: "ran"; result: GoalLoopResult };

/**
 * Run a chat `/goal` message through the goal loop. `agent` is one turn of the conversation's
 * Bot (the ordinary turn runner), so the loop's answer is the Bot actually working on the
 * condition, and the judge is the deployment's completer.
 */
export async function runGoalFromChat(input: {
  text: string;
  ownerUserId: string;
  runId: string;
  agentId?: string;
  /** One iteration: the Bot's reply to the condition given what it has said so far. */
  agent: (instruction: string, iteration: number) => Promise<string>;
  judge: (prompt: string, signal?: AbortSignal) => Promise<string>;
  plan: {
    store: GoalLoopDeps["store"];
    ledger?: GoalLoopDeps["ledger"];
    maxIterations?: number;
  };
  signal?: AbortSignal;
}): Promise<GoalChatOutcome> {
  if (parseGoalCommand(input.text) === null) return { kind: "not-goal" };
  const condition = parseGoalCommand(input.text) as string;
  if (!condition) return { kind: "empty" };
  const result = await runGoalLoop(
    {
      store: input.plan.store,
      ...(input.plan.ledger ? { ledger: input.plan.ledger } : {}),
      ...(input.plan.maxIterations !== undefined
        ? { maxIterations: input.plan.maxIterations }
        : {}),
      judge: input.judge,
      agent: ({ condition: goal, transcript, iteration }) =>
        input.agent(
          [
            `Goal condition: ${goal}`,
            iteration > 1
              ? `Iteration ${iteration}. Earlier attempts did not satisfy the condition yet.`
              : "First attempt.",
            transcript.length > 0
              ? `Conversation so far:\n${transcript
                  .map((message) => `${message.role}: ${message.text}`)
                  .join("\n")}`
              : "",
            "Continue working toward the condition and report what you have done.",
          ]
            .filter(Boolean)
            .join("\n\n"),
          iteration,
        ),
    },
    {
      ownerUserId: input.ownerUserId,
      condition,
      runId: input.runId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  return { kind: "ran", result };
}

/**
 * Switch plan mode on for a conversation: a `plan_runs` row with `source = "chat"`. The runtime
 * asks `planModeForThread` before each run, so the next turn's prompt carries the plan-mode
 * instruction until the run is closed or removed.
 */
export async function enterPlanModeFromChat(input: {
  store: PlanStore;
  ownerUserId: string;
  threadId: string;
}): Promise<PlanRunRecord | null> {
  const existing = (await input.store.list(input.ownerUserId)).find(
    (run) =>
      run.mode === "plan" &&
      run.source === "chat" &&
      run.threadId === input.threadId &&
      (run.status === "open" || run.status === "running"),
  );
  if (existing) return existing;
  return input.store.create({
    ownerUserId: input.ownerUserId,
    mode: "plan",
    source: "chat",
    threadId: input.threadId,
    status: "open",
  });
}

/** The instruction appended to a Bot's prompt while the conversation is in plan mode. */
export function planModeInstruction(condition?: string | null): string {
  return [
    "PLAN MODE IS ON for this conversation.",
    "Do not take actions that change anything yet. Investigate what you need, then reply with a short, concrete plan: the steps, the files or systems each touches, and the risks.",
    "End the plan with the sentence: 'Ready to proceed when you are.'",
    ...(condition
      ? [`The person's stated goal for this plan: ${condition}`]
      : []),
  ].join("\n");
}

/** The task class a routed turn runs under: automation for routines, default for chat. */
export function taskClassForInitiator(
  initiator: { kind: string } | undefined,
): TaskClass {
  return initiator?.kind === "routine" || initiator?.kind === "responsibility"
    ? "automation"
    : "default";
}

/**
 * Apply a person's model route to a turn's model, and refuse the turn when the route's cost
 * ceiling is already reached.
 *
 * - A route with a usable candidate replaces `defaultModel` with the candidate and records
 *   `model_route_usage` (zero cost: the loop does not price tokens) so the ceiling sees the run.
 * - A route whose chain has no candidate falls back to the deployment model (the last candidate
 *   of the chain is never reached here because `available` accepts every candidate; a chain that
 *   is entirely unavailable is the only null case).
 * - `exceedsCostLimit` refuses before the model is called, with a sentence naming the limit.
 */
export async function applyModelRoute(input: {
  model: { provider: "openai" | "anthropic"; defaultModel: string };
  ownerUserId: string;
  taskClass: TaskClass;
  runId?: string;
  routes: ModelRouteStore;
  available?: (candidate: string) => Promise<boolean> | boolean;
}): Promise<{
  model: { provider: "openai" | "anthropic"; defaultModel: string };
  route: ResolvedRoute | null;
  spentMicros: number;
}> {
  const list = await input.routes.list(input.ownerUserId).catch(() => []);
  const route = await resolveRoute({
    routes: list,
    taskClass: input.taskClass,
    ...(input.available ? { available: input.available } : {}),
  });
  if (!route) return { model: input.model, route: null, spentMicros: 0 };
  const spentMicros = await input.routes
    .spentToday(input.ownerUserId)
    .catch(() => 0);
  if (exceedsCostLimit(route, spentMicros)) {
    throw new ModelRouteRefusedError(
      `The ${input.taskClass} model route's cost limit of ${route.costLimitMicros} micro-dollars is reached for today. Raise the limit or wait for the next UTC day.`,
      409,
    );
  }
  const separator = route.model.indexOf("/");
  const provider =
    separator > 0 ? route.model.slice(0, separator) : input.model.provider;
  const defaultModel =
    separator > 0 ? route.model.slice(separator + 1) : route.model;
  if (!defaultModel) return { model: input.model, route, spentMicros };
  await input.routes
    .recordUsage({
      ownerUserId: input.ownerUserId,
      taskClass: input.taskClass,
      ...(input.runId ? { runId: input.runId } : {}),
      model: route.model,
      costMicros: 0,
      inputTokens: 0,
      outputTokens: 0,
    })
    .catch(() => undefined);
  return {
    model: { provider: provider as "openai" | "anthropic", defaultModel },
    route,
    spentMicros,
  };
}

/** A `plan_runs` row with source `chat` for the conversation, when plan mode is on. */
export type PlanModeLookup = (
  ownerUserId: string,
  threadId: string,
) => Promise<PlanRunRecord | null>;

/**
 * The per-run `AgentLoopModelRouting` for one owner: resolves the route (and refuses over the
 * cost ceiling) when the run starts, and records usage against the routed model when it finishes.
 */
export function modelRoutingForRun(input: {
  routes: ModelRouteStore;
  ownerUserId: string;
  taskClass?: TaskClass;
  available?: (candidate: string) => Promise<boolean> | boolean;
}): import("../copilot-layer/agent-loop").AgentLoopModelRouting {
  const taskClass = input.taskClass ?? "default";
  return {
    ownerUserId: input.ownerUserId,
    taskClass,
    async resolve(run) {
      const applied = await applyModelRoute({
        model: { provider: "openai", defaultModel: "" },
        ownerUserId: run.ownerUserId,
        taskClass: run.taskClass,
        runId: run.runId,
        routes: input.routes,
        ...(input.available ? { available: input.available } : {}),
      });
      if (!applied.route) return null;
      // The route already recorded the run at zero cost; the loop records its tokens on finish.
      return {
        model: applied.route.model,
        fallbacks: applied.route.fallbacks,
      };
    },
    async record(usage) {
      await input.routes
        .recordUsage({
          ownerUserId: usage.ownerUserId,
          taskClass: usage.taskClass,
          runId: usage.runId,
          model: usage.model,
          costMicros: 0,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        })
        .catch(() => undefined);
    },
  };
}

export type { PlanMode } from "./plan";
