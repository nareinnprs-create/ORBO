/**
 * Wiring for the G1–G8 parity modules.
 *
 * One `buildParity` call constructs the stores, services and routes from the deployment's database
 * and collaborators (model completer, ledger, audit). `index.ts` passes the result into `createApp`
 * as a single appended argument; `app.ts` mounts the routers under their `/api/...` prefixes.
 */
import type { AuditReader, AuditStore } from "../audit";
import type { Database } from "../db/client";
import type { TaskLedger } from "../work/tasks";
import {
  createDashboardRoutes,
  createDashboardStore,
  type DashboardRoutesDeps,
} from "./dashboard";
import {
  createModelRouteStore,
  createModelRoutes,
  type ModelRoutesDeps,
} from "./models";
import { createPlanRoutes, createPlanStore, type PlanRoutesDeps } from "./plan";
import {
  createSideQuestionRoutes,
  type SideQuestionRoutesDeps,
} from "./side-question";
import {
  createSubagentRoutes,
  createSubagentService,
  createSubagentStore,
  type SubagentRunner,
} from "./subagents";
import {
  createTraceRoutes,
  createTraceStore,
  type TraceRoutesDeps,
} from "./traces";
import {
  createWorkflowRoutes,
  createWorkflowStore,
  type WorkflowSkillStore,
  type WorkflowTurnRunner,
} from "./workflows";
import {
  createWorktreeRoutes,
  createWorktreeService,
  createWorktreeStore,
  type WorktreeRunner,
} from "./worktrees";

export type ParityDeps = {
  database: Database;
  auditStore?: AuditStore;
  auditReader?: AuditReader;
  ledger?: TaskLedger;
  /** Model completer used by the goal judge and the side-question agent. */
  complete?: (prompt: string, signal?: AbortSignal) => Promise<string>;
  /** Whether a model candidate is usable for routing (missing key, allowlist). */
  modelAvailable?: (candidate: string) => Promise<boolean> | boolean;
  /** Subagent turn runner; absent leaves subagents spawnable but not runnable. */
  subagentRunner?: SubagentRunner;
  /** Coding-run runner for worktrees; absent leaves worktrees creatable but not runnable. */
  worktreeRunner?: WorktreeRunner;
  /** Skills store the workflow/hook definitions mirror into. */
  skills?: WorkflowSkillStore;
  /** Turn runner a workflow step / hook action executes through. */
  workflowRunner?: WorkflowTurnRunner;
  /** Per-owner concurrency cap override for the dashboard. */
  maxRunning?: DashboardRoutesDeps["maxRunning"];
  /** Thread reader for `/compact` when the request carries no messages. */
  readThread?: DashboardRoutesDeps["readThread"];
};

export function buildParity(deps: ParityDeps) {
  const complete = deps.complete;
  const planStore = createPlanStore(deps.database);
  const plan: PlanRoutesDeps = {
    store: planStore,
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(deps.ledger ? { ledger: deps.ledger } : {}),
    ...(complete
      ? {
          judge: (prompt, signal) => complete(prompt, signal),
          agent: async ({ condition, transcript, iteration }) => {
            const history = transcript
              .map((message) => `${message.role}: ${message.text}`)
              .join("\n");
            return complete(
              [
                `Goal condition: ${condition}`,
                iteration > 1
                  ? `Iteration ${iteration}. Earlier attempts did not satisfy the condition yet.`
                  : "First attempt.",
                history ? `Conversation so far:\n${history}` : "",
                "Continue working toward the condition and report what you have done.",
              ]
                .filter(Boolean)
                .join("\n\n"),
            );
          },
        }
      : {}),
  };

  const subagents = createSubagentService({
    store: createSubagentStore(deps.database),
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(deps.ledger ? { ledger: deps.ledger } : {}),
    ...(deps.subagentRunner ? { runner: deps.subagentRunner } : {}),
  });

  const worktrees = createWorktreeService({
    store: createWorktreeStore(deps.database),
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(deps.ledger ? { ledger: deps.ledger } : {}),
    ...(deps.worktreeRunner ? { runner: deps.worktreeRunner } : {}),
  });

  const dashboard: DashboardRoutesDeps = {
    store: createDashboardStore(deps.database),
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(complete ? { summarize: (prompt) => complete(prompt) } : {}),
    ...(deps.maxRunning ? { maxRunning: deps.maxRunning } : {}),
    ...(deps.readThread ? { readThread: deps.readThread } : {}),
  };

  const models: ModelRoutesDeps = {
    store: createModelRouteStore(deps.database),
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(deps.modelAvailable ? { available: deps.modelAvailable } : {}),
  };

  const workflows = {
    store: createWorkflowStore(deps.database),
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(deps.skills ? { skills: deps.skills } : {}),
    ...(deps.workflowRunner ? { runTurn: deps.workflowRunner } : {}),
  };

  const sideQuestion: SideQuestionRoutesDeps = {
    ...(complete ? { ask: (prompt, signal) => complete(prompt, signal) } : {}),
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
  };

  const traces: TraceRoutesDeps = {
    store: createTraceStore(deps.database),
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
    ...(deps.auditReader ? { auditReader: deps.auditReader } : {}),
    ...(deps.ledger ? { ledger: deps.ledger } : {}),
  };

  return {
    plan,
    /** G1: plan-mode lookup for a chat thread (a `plan_runs` row with source `chat`). */
    planModeForThread: (ownerUserId: string, threadId: string) =>
      planStore.planModeForThread(ownerUserId, threadId),
    subagents,
    worktrees,
    dashboard,
    models,
    workflows,
    sideQuestion,
    traces,
    /** Router factories bound to the built services. */
    routes: {
      plan: (requireUser: Parameters<typeof createPlanRoutes>[1]) =>
        createPlanRoutes(plan, requireUser),
      subagents: (requireUser: Parameters<typeof createSubagentRoutes>[1]) =>
        createSubagentRoutes(subagents, requireUser),
      worktrees: (requireUser: Parameters<typeof createWorktreeRoutes>[1]) =>
        createWorktreeRoutes(worktrees, requireUser),
      dashboard: (requireUser: Parameters<typeof createDashboardRoutes>[1]) =>
        createDashboardRoutes(dashboard, requireUser),
      models: (requireUser: Parameters<typeof createModelRoutes>[1]) =>
        createModelRoutes(models, requireUser),
      workflows: (requireUser: Parameters<typeof createWorkflowRoutes>[1]) =>
        createWorkflowRoutes(workflows, requireUser),
      sideQuestion: (
        requireUser: Parameters<typeof createSideQuestionRoutes>[1],
      ) => createSideQuestionRoutes(sideQuestion, requireUser),
      traces: (requireUser: Parameters<typeof createTraceRoutes>[1]) =>
        createTraceRoutes(traces, requireUser),
    },
  };
}

export type Parity = ReturnType<typeof buildParity>;
