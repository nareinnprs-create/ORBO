/**
 * G41 - in-app announcements.
 *
 * A deployment-level notice the signed-in app draws as a banner at the top of every route (the
 * sibling of the degraded-service banner). Announcements are operator-authored: an admin creates
 * one with a title, an optional body and an optional expiry; the app reads the active list and a
 * person may dismiss one locally. There is no per-user read state on the server - a dismissal is
 * a browser preference, so the same notice stays dismissed across reloads without a write.
 *
 * `GET /api/announcements` answers the active notices (not expired, newest first, capped) for any
 * signed-in caller. `POST /api/announcements` is admin-only and records the announcement.
 */
import { desc, gt, isNull, or } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { announcements } from "../db/schema/announcements";

export type AnnouncementRecord = {
  id: string;
  title: string;
  body: string | null;
  /** When the notice stops showing; null means it never expires. */
  expiresAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
};

export type AnnouncementStore = {
  listActive(now?: Date): Promise<AnnouncementRecord[]>;
  create(input: {
    title: string;
    body: string | null;
    expiresAt: Date | null;
    createdBy: string | null;
  }): Promise<AnnouncementRecord>;
};

export const MAX_ANNOUNCEMENTS = 20;

const createInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().max(2000).optional(),
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

export function createAnnouncementStore(database: Database): AnnouncementStore {
  return {
    async listActive(now = new Date()) {
      const rows = await database
        .select()
        .from(announcements)
        .where(
          or(isNull(announcements.expiresAt), gt(announcements.expiresAt, now)),
        )
        .orderBy(desc(announcements.createdAt))
        .limit(MAX_ANNOUNCEMENTS);
      return rows;
    },
    async create(input) {
      const [row] = await database
        .insert(announcements)
        .values({
          id: crypto.randomUUID(),
          title: input.title,
          body: input.body,
          expiresAt: input.expiresAt,
          createdBy: input.createdBy,
          createdAt: new Date(),
        })
        .returning();
      if (!row) throw new Error("announcement insert returned no row.");
      return row;
    },
  };
}

function dto(row: AnnouncementRecord) {
  return {
    id: row.id,
    title: row.title,
    body: row.body ?? null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function createAnnouncementRoutes(
  store: AnnouncementStore,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser, bodyLimit({ maxSize: 8_000 }));

  /** The active announcements for any signed-in caller, newest first. */
  routes.get("/", async (context) =>
    context.json({ announcements: (await store.listActive()).map(dto) }),
  );

  /** Admin-only: author a new announcement. */
  routes.post("/", async (context) => {
    const actor = context.var.actor;
    if (actor.role !== "admin") {
      return context.json(
        { error: "Only an administrator can publish an announcement." },
        403,
      );
    }
    const raw = await context.req.json().catch(() => null);
    const parsed = createInput.safeParse(raw);
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid announcement." },
        400,
      );
    }
    const row = await store.create({
      title: parsed.data.title,
      body: parsed.data.body ?? null,
      expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
      createdBy: actor.id,
    });
    return context.json({ announcement: dto(row) }, 201);
  });

  return routes;
}
