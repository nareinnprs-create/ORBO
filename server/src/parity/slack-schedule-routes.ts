/**
 * G30 routes: scheduled Slack messages under `/api/slack/schedules`.
 *
 * The schedule store is optional: a deployment without a database still answers 503 rather than
 * pretending it accepted a schedule. `configured` says whether a Slack webhook sender exists, so
 * the screen can explain why scheduling is unavailable instead of failing on submit.
 */
import { Hono } from "hono";
import type { AppVariables } from "../auth/guards";
import type { SlackSender } from "../sends/slack";
import { jsonBody, type RequireUser } from "./common";
import {
  parseSlackScheduleInput,
  SLACK_SCHEDULE_TARGET,
  SlackScheduleError,
  type SlackScheduleStore,
  scheduleSlackMessage,
} from "./slack-schedule";

export type SlackScheduleRoutesDeps = {
  store: SlackScheduleStore;
  /** Present when the deployment holds a Slack bot token; absent leaves scheduling unavailable. */
  sender?: SlackSender;
  configured: boolean;
};

export function createSlackScheduleRoutes(
  deps: SlackScheduleRoutesDeps,
  requireUser: RequireUser,
) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", requireUser, async (context) => {
    const schedules = await deps.store.list(context.var.actor.id);
    return context.json({
      configured: deps.configured,
      target: SLACK_SCHEDULE_TARGET,
      schedules,
    });
  });

  routes.post("/", requireUser, async (context) => {
    if (!deps.configured || !deps.sender) {
      return context.json(
        {
          error:
            "Scheduling a Slack message needs a `slack-bot` connector credential and ORBO_SLACK_SCHEDULE_CHANNEL on this deployment.",
        },
        503,
      );
    }
    try {
      const input = parseSlackScheduleInput(await jsonBody(context.req.raw));
      // Ask Slack first: a missing channel or a refused schedule is a 400/502 now, never a row
      // that sits `scheduled` forever.
      const scheduled = await scheduleSlackMessage({
        sender: deps.sender,
        text: input.text,
        scheduledFor: input.scheduledFor,
      });
      const schedule = await deps.store.create({
        ownerUserId: context.var.actor.id,
        ...input,
        providerId: scheduled.providerId,
      });
      return context.json({ schedule }, 201);
    } catch (error) {
      if (error instanceof SlackScheduleError) {
        return context.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  routes.delete("/:id", requireUser, async (context) => {
    const removed = await deps.store.cancel(
      context.var.actor.id,
      context.req.param("id"),
    );
    if (!removed) {
      return context.json(
        { error: "That scheduled message was not found." },
        404,
      );
    }
    return context.body(null, 204);
  });

  return routes;
}
