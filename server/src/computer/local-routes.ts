/**
 * G11 - local computer use API: the per-user opt-in gate and the audited local action endpoint.
 *
 * Mounted at `/api/local-computer`. The opt-in is stored per user (`localComputerUse`); a local
 * action is refused until the person opted in and the desktop sidecar is connected. The sidecar is
 * installed by the deployment (the desktop app's connection); absent, every action answers 503.
 */
import { Hono, type MiddlewareHandler } from "hono";
import type { AuditStore } from "../audit";
import { recordAuditEvent } from "../audit";
import type { AppVariables } from "../auth/guards";
import {
  type LocalSidecar,
  type LocalUseStore,
  parseLocalAction,
  performLocalAction,
} from "./local-use";

export function createLocalComputerRoutes(
  store: LocalUseStore,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  options: {
    sidecar?: () => LocalSidecar | null;
    auditStore?: AuditStore;
  } = {},
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);
  routes.get("/", async (context) =>
    context.json(await store.get(context.var.actor.id)),
  );
  routes.put("/", async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      enabled?: unknown;
    } | null;
    if (typeof body?.enabled !== "boolean")
      return context.json({ error: "Expected { enabled }." }, 400);
    const state = await store.set(context.var.actor.id, body.enabled);
    if (options.auditStore)
      await recordAuditEvent(options.auditStore, {
        eventType: "computer.local_use_changed",
        targetType: "local_computer_use",
        targetId: context.var.actor.id,
        actorUserId: context.var.actor.id,
        payload: { enabled: state.enabled },
      }).catch(() => undefined);
    return context.json(state);
  });
  routes.post("/action", async (context) => {
    const action = parseLocalAction(await context.req.json().catch(() => null));
    if (!action)
      return context.json({ error: "A local action is required." }, 400);
    const state = await store.get(context.var.actor.id);
    const outcome = await performLocalAction({
      enabled: state.enabled,
      sidecar: options.sidecar?.() ?? null,
      action,
    });
    if (!outcome.ok)
      return context.json({ error: outcome.error }, outcome.status);
    if (options.auditStore)
      await recordAuditEvent(options.auditStore, {
        eventType: "computer.local_action",
        targetType: "local_computer_use",
        targetId: context.var.actor.id,
        actorUserId: context.var.actor.id,
        // The gesture kind only: typed text is a credential the model must not have.
        payload: { kind: action.kind },
      }).catch(() => undefined);
    return context.json({ ok: true, result: outcome.result });
  });
  return routes;
}
