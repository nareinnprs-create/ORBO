/**
 * Finance transport: CSV import, categorized spending summary and the
 * savings-goal action (Phase 6; 24 §4, F-04).
 *
 * A thin layer over `finance.ts` and the unified task ledger. One import is one
 * task + one run + one receipt, keyed by the request's import key so a replay
 * imports nothing twice; the report is never stored, so a read re-runs the
 * deterministic analyzer over the CSV the caller sent with that same key. The
 * savings-goal action writes through the goals store — a `responsibilities`
 * row in the `Finances` category with the two fixed milestones — never a
 * second table.
 */
import { randomUUID } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppVariables } from "../auth/guards";
import {
  ResponsibilityNotFoundError,
  ResponsibilityRefusedError,
  type ResponsibilityStore,
} from "../responsibilities/types";
import { createSavingsGoal, isSavingsGoal, runFinanceTask } from "./finance";
import { type TaskLedger, TaskLedgerError } from "./tasks";

/** How much of an import request is CSV text: the analyzer's own 500 KB cap plus envelope. */
const FINANCE_IMPORT_LIMIT_BYTES = 600 * 1024;

const IMPORT_KEY_PREFIX = "finance-import:";

/** The import's ledger key: one key per import, stable across a replay. */
function importKey(raw: string): string {
  return `${IMPORT_KEY_PREFIX}${raw}`;
}

async function json(request: Request): Promise<unknown> {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim() !==
    "application/json"
  )
    return undefined;
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

export type FinanceRouteDeps = {
  ledger: TaskLedger;
  /** The goals model the savings-goal action writes through. */
  goals: Pick<ResponsibilityStore, "create">;
  /** Reads the person's own savings goals from the goals model, never a second store. */
  listGoals: (
    ownerUserId: string,
  ) => Promise<Parameters<typeof isSavingsGoal>[0][]>;
};

export function createFinanceRoutes(
  deps: FinanceRouteDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use(
    "*",
    requireUser,
    bodyLimit({ maxSize: FINANCE_IMPORT_LIMIT_BYTES }),
  );
  routes.onError((error, context) => {
    if (error instanceof ResponsibilityNotFoundError)
      return context.json({ error: error.message }, 404);
    if (error instanceof ResponsibilityRefusedError)
      return context.json({ error: error.message }, 400);
    if (error instanceof TaskLedgerError)
      return context.json({ error: error.message }, 409);
    console.error(
      JSON.stringify({
        type: "finance-route-error",
        errorType: error.name,
        timestamp: new Date().toISOString(),
      }),
    );
    return context.json({ error: "Finance is unavailable. Try again." }, 503);
  });

  /**
   * Import one transaction CSV. A valid CSV answers 201 with the task, run,
   * receipt and categorized report; an invalid one answers 422 with the same
   * triple, the failed run and the row-carrying reason, because the ledger
   * owns the failure rather than the transport.
   */
  routes.post("/imports", async (context) => {
    const input = await json(context.req.raw);
    const body =
      input && typeof input === "object" && !Array.isArray(input)
        ? (input as { csv?: unknown; key?: unknown })
        : undefined;
    if (typeof body?.csv !== "string")
      throw new ResponsibilityRefusedError(
        "Send the transaction CSV to import.",
      );
    const key =
      typeof body.key === "string" && body.key.trim()
        ? body.key.trim().slice(0, 200)
        : randomUUID();
    const result = await runFinanceTask({
      ledger: deps.ledger,
      key: importKey(key),
      csv: body.csv,
    });
    return context.json(
      {
        key,
        task: result.task,
        run: result.run,
        receipt: result.receipt,
        report: result.report,
        offered: result.offered,
      },
      result.report ? 201 : 422,
    );
  });

  /**
   * The categorized summary for an import already in the ledger. The report is
   * derived, so it is re-derived from the CSV the caller supplies under the
   * same key; a key the ledger does not know answers 404 rather than inventing
   * a summary for an import that never happened.
   */
  routes.get("/imports/:key", async (context) => {
    const key = context.req.param("key");
    const task = await deps.ledger.findByKey(importKey(key));
    if (!task) return context.json({ error: "There is no such import." }, 404);
    const csv = context.req.query("csv");
    if (typeof csv !== "string")
      throw new ResponsibilityRefusedError(
        "Send the imported CSV to summarize.",
      );
    const result = await runFinanceTask({
      ledger: deps.ledger,
      key: importKey(key),
      csv,
    });
    return context.json({
      key,
      task: result.task,
      run: result.run,
      receipt: result.receipt,
      report: result.report,
    });
  });

  /** The person's own savings goals, newest first. */
  routes.get("/savings-goals", async (context) =>
    context.json({
      goals: (await deps.listGoals(context.var.actor.id)).filter(isSavingsGoal),
    }),
  );

  /** Create the savings goal from a spending import: two fixed milestones, Finances. */
  routes.post("/savings-goals", async (context) => {
    const input = await json(context.req.raw);
    const body =
      input && typeof input === "object" && !Array.isArray(input)
        ? (input as {
            agentId?: unknown;
            channelId?: unknown;
            source?: unknown;
            title?: unknown;
          })
        : undefined;
    if (
      typeof body?.agentId !== "string" ||
      typeof body.channelId !== "string" ||
      typeof body.source !== "string"
    )
      throw new ResponsibilityRefusedError(
        "Send the Bot, conversation and spending summary to base the goal on.",
      );
    const goal = await createSavingsGoal({
      store: deps.goals,
      ownerUserId: context.var.actor.id,
      agentId: body.agentId,
      channelId: body.channelId,
      source: body.source,
      ...(typeof body.title === "string" ? { title: body.title } : {}),
    });
    return context.json({ goal }, 201);
  });

  return routes;
}
