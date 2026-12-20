/**
 * G31 routes: the automation model class and fatigue/backoff metrics for routine runs.
 *
 * `GET /api/automations/metrics` answers the deployment-wide fatigue numbers plus one row per
 * routine's health (owner-scoped when the caller is not an admin — a person sees their own
 * routines' health, an administrator sees the whole deployment). `GET /api/automations/health`
 * answers just the caller's rows. The model class is a constant: routine runs are always routed
 * under `automation`, and this route says so rather than leaving a client to guess.
 */
import { Hono } from "hono";
import type { AppVariables } from "../auth/guards";
import {
  AUTOMATION_MODEL_CLASS,
  type AutomationHealthStore,
  summarizeAutomationHealth,
} from "./automation";
import type { RequireUser } from "./common";

export type AutomationRoutesDeps = {
  health: AutomationHealthStore;
  /** Only an administrator may read every person's routines; a plain caller is owner-scoped. */
  isAdmin: (userId: string) => Promise<boolean>;
};

export function createAutomationRoutes(
  deps: AutomationRoutesDeps,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/metrics", requireUser, async (context) => {
    const actorId = context.var.actor.id;
    const admin = await deps.isAdmin(actorId).catch(() => false);
    const rows = await deps.health.list(500);
    const scoped = admin
      ? rows
      : rows.filter((row) => row.ownerUserId === actorId);
    return context.json({
      modelClass: AUTOMATION_MODEL_CLASS,
      metrics: summarizeAutomationHealth(scoped),
      health: scoped,
    });
  });

  routes.get("/health", requireUser, async (context) => {
    const actorId = context.var.actor.id;
    const rows = await deps.health.list(500);
    return context.json({
      modelClass: AUTOMATION_MODEL_CLASS,
      health: rows.filter((row) => row.ownerUserId === actorId),
    });
  });

  return routes;
}
