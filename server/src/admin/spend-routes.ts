/**
 * The signed-in person's own spend, for the manager dashboard's Usage card (D4).
 *
 * Thin over `governance-store.usageSummary`, scoped to the caller: the admin usage route
 * answers the whole deployment, this one answers "what my Bots spent". No costs are
 * invented here — `usage_metering` carries the micro-dollar cost computed at record
 * time from `model_prices`, and zero means no price is configured for that model.
 */
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { UsageTotals } from "./governance-store";

export type SpendByBotRow = {
  agentId: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
};

export type SpendSummary = {
  days: number;
  totals: UsageTotals;
  byBot: SpendByBotRow[];
  byModel: {
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costMicros: number;
  }[];
};

export type SpendReader = (options: {
  days: number;
  userId: string;
}) => Promise<SpendSummary>;

export function createSpendRoutes(
  readSpend: SpendReader,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const raw = context.req.query("days");
    const days = Math.min(Math.max(Number(raw ?? 30) || 30, 1), 365);
    return context.json(
      await readSpend({ days, userId: context.var.actor.id }),
    );
  });

  return routes;
}
