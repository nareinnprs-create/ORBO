import { and, desc, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { BotAccessCheck } from "../agents/profile-policy";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import {
  type EvidenceBundleData,
  evidenceBundles,
} from "../db/schema/components";

/**
 * Evidence bundles a Bot produced, stored per Bot and owner.
 *
 * Written where a bundle is produced (a headless turn calling `showEvidenceBundle`, and the
 * browser recording the same call), read by `GET /api/evidence-bundles?botId=...` under the same
 * `canUseBot` check every Bot-scoped read uses, so a person only sees bundles of Bots they can use.
 */
export type { EvidenceBundleData };

export type EvidenceBundleRecord = {
  id: string;
  ownerUserId: string;
  botId: string;
  threadId: string | null;
  title: string;
  caption: string | null;
  summary: string;
  files: EvidenceBundleData["files"];
  createdAt: Date;
};

/** How many bundles a list answers with when the caller names no limit, and the most it may ask for. */
export const EVIDENCE_BUNDLE_LIST_DEFAULT = 50;
export const EVIDENCE_BUNDLE_LIST_MAX = 200;

export type EvidenceBundleStore = {
  /** Record one bundle; returns the saved row. */
  record(input: {
    ownerUserId: string;
    botId: string;
    threadId?: string | null;
    data: EvidenceBundleData;
  }): Promise<EvidenceBundleRecord>;
  /** The newest bundles of one Bot, scoped to the person who owns them. */
  list(input: {
    ownerUserId: string;
    botId: string;
    limit?: number;
  }): Promise<EvidenceBundleRecord[]>;
  /** One bundle, only when it belongs to this person and this Bot. */
  get(input: {
    ownerUserId: string;
    botId: string;
    id: string;
  }): Promise<EvidenceBundleRecord | null>;
};

export function createEvidenceBundleStore(
  database: Database,
): EvidenceBundleStore {
  return {
    async record(input) {
      const [row] = await database
        .insert(evidenceBundles)
        .values({
          id: crypto.randomUUID(),
          ownerUserId: input.ownerUserId,
          botId: input.botId,
          threadId: input.threadId ?? null,
          title: input.data.title,
          caption: input.data.caption ?? null,
          summary: input.data.summary,
          files: input.data.files,
        })
        .returning();
      if (!row) throw new Error("The evidence bundle could not be saved.");
      return row;
    },
    async list(input) {
      const limit = Math.min(
        Math.max(input.limit ?? EVIDENCE_BUNDLE_LIST_DEFAULT, 1),
        EVIDENCE_BUNDLE_LIST_MAX,
      );
      return database
        .select()
        .from(evidenceBundles)
        .where(
          and(
            eq(evidenceBundles.ownerUserId, input.ownerUserId),
            eq(evidenceBundles.botId, input.botId),
          ),
        )
        .orderBy(desc(evidenceBundles.createdAt))
        .limit(limit);
    },
    async get(input) {
      const [row] = await database
        .select()
        .from(evidenceBundles)
        .where(
          and(
            eq(evidenceBundles.id, input.id),
            eq(evidenceBundles.ownerUserId, input.ownerUserId),
            eq(evidenceBundles.botId, input.botId),
          ),
        )
        .limit(1);
      return row ?? null;
    },
  };
}

/**
 * What a browser may post to record a bundle: the `showEvidenceBundle` arguments plus the Bot and
 * optional thread it was drawn in. Bounded like the headless schema so a live call cannot write a
 * row the headless path would refuse.
 */
export const evidenceBundleDataSchema = z.object({
  title: z.string().trim().min(1).max(160),
  caption: z.string().max(400).optional(),
  summary: z.string().min(1).max(20_000),
  files: z
    .array(
      z.object({
        name: z.string().min(1).max(400),
        size: z.string().max(40).optional(),
        note: z.string().max(2_000).optional(),
      }),
    )
    .max(200),
});

const evidenceBundleBodySchema = evidenceBundleDataSchema.extend({
  botId: z.string().trim().min(1).max(200),
  threadId: z.string().trim().min(1).max(200).nullable().optional(),
});

/**
 * `GET /api/evidence-bundles?botId=...[&limit=...]` - owner- and Bot-scoped through `canUseBot`.
 *
 * The list answers at most `EVIDENCE_BUNDLE_LIST_DEFAULT` (50) bundles, newest first; a caller may
 * ask for up to `EVIDENCE_BUNDLE_LIST_MAX` (200) with `limit`. `GET /:id?botId=...` reads one
 * bundle back under the same checks, so a detail view never needs the whole list.
 *
 * `POST /` records a bundle the browser produced (the REA gallery card calling `showEvidenceBundle`
 * in a live chat, where the call runs in the browser and not in the server-side headless turn).
 * Owner comes from the session, never the body; the Bot is checked with `canUseBot` and the payload
 * with `evidenceBundleDataSchema`, so the browser and the headless turn write the same rows.
 */
export function createEvidenceBundleRoutes(
  store: EvidenceBundleStore,
  requireUser: MiddlewareHandler,
  canUseBot: BotAccessCheck,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);
  routes.get("/", async (context) => {
    const botId = (context.req.query("botId") ?? "").trim();
    if (!botId) {
      return context.json({ error: "The Bot is required." }, 400);
    }
    if (!(await canUseBot(context.var.actor, botId))) {
      return context.json({ error: "There is no such Bot." }, 404);
    }
    const rawLimit = context.req.query("limit");
    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        return context.json(
          { error: "The limit must be a positive number." },
          400,
        );
      }
      limit = parsed;
    }
    const bundles = await store.list({
      ownerUserId: context.var.actor.id,
      botId,
      ...(limit !== undefined ? { limit } : {}),
    });
    return context.json({ bundles });
  });
  routes.post("/", async (context) => {
    const body = await context.req.json().catch(() => undefined);
    const parsed = evidenceBundleBodySchema.safeParse(body);
    if (!parsed.success) {
      return context.json({ error: "Enter a valid evidence bundle." }, 400);
    }
    const { botId, threadId, ...data } = parsed.data;
    if (!(await canUseBot(context.var.actor, botId))) {
      return context.json({ error: "There is no such Bot." }, 404);
    }
    const bundle = await store.record({
      ownerUserId: context.var.actor.id,
      botId,
      threadId: threadId ?? null,
      data,
    });
    return context.json({ bundle }, 201);
  });
  routes.get("/:id", async (context) => {
    const botId = (context.req.query("botId") ?? "").trim();
    if (!botId) {
      return context.json({ error: "The Bot is required." }, 400);
    }
    if (!(await canUseBot(context.var.actor, botId))) {
      return context.json({ error: "There is no such Bot." }, 404);
    }
    const bundle = await store.get({
      ownerUserId: context.var.actor.id,
      botId,
      id: context.req.param("id"),
    });
    if (!bundle) {
      return context.json({ error: "There is no such evidence bundle." }, 404);
    }
    return context.json({ bundle });
  });
  return routes;
}
