import { and, desc, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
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
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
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
  };
}

/** `GET /api/evidence-bundles?botId=...` — owner- and Bot-scoped through `canUseBot`. */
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
    const bundles = await store.list({
      ownerUserId: context.var.actor.id,
      botId,
    });
    return context.json({ bundles });
  });
  return routes;
}
