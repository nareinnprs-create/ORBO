/**
 * G46 - client crash/ANR reports and log spill with acknowledgements.
 *
 * The browser and desktop clients keep a small ring of structured log lines on disk (or in memory)
 * and, when the tab or window dies, spill whatever is left to this endpoint. Two event shapes
 * arrive here:
 *
 * - `crash` - an uncaught exception or unhandled rejection the client caught before it died.
 * - `anr` - the main thread was unresponsive for longer than the client's budget (a "not
 *   responding" report: the page did not answer a heartbeat ping in time).
 *
 * Every report is owner-scoped: the store stamps the caller's id on every row and only ever reads
 * the caller's own rows back. A report is a small allowlisted object - message, stack, client
 * build, platform and a bounded breadcrumb array - never a raw request or a credential; the
 * message is scrubbed through `scrubText` before it is stored, so a token that ended up in a
 * stack trace does not become a credential store.
 *
 * Acknowledgements: the client spools spilled lines locally and only drops them once the server
 * has acknowledged them. `POST /api/client-reports` answers `{ accepted, ids }`; `GET
 * /api/client-reports/acks?since=<ms>` answers the ids the server has durably accepted at or after
 * `since` (bounded), so a client that lost its ack response can replay its spool and learn which
 * entries are already stored without re-sending them. `GET /api/client-reports` lists the
 * caller's own reports, newest first, for the replay viewer.
 *
 * The route is mounted by `createApp` when a store is supplied; `index.ts` builds one from the
 * deployment's database. Tests drive the route with an in-memory store.
 */
import { and, desc, eq, gte } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import {
  type ClientReportBreadcrumb,
  clientReports,
} from "../db/schema/telemetry";
import { scrubCommand } from "./scrub";

/** One crash or ANR report as the client sends it. */
export type ClientReportInput = {
  /** Client-generated id; a replay with the same id is a no-op (idempotent). */
  id: string;
  kind: "crash" | "anr";
  /** Human-readable summary, already bounded by the client. */
  message: string;
  stack?: string | null;
  /** Client build / platform, for triage only. */
  client?: string | null;
  platform?: string | null;
  /** Bounded breadcrumb trail: `{ at, level, message }` entries. */
  breadcrumbs?: ClientReportBreadcrumb[];
  /** When the client observed the event (ms since epoch). */
  occurredAt: number;
};

export type ClientReportRecord = ClientReportInput & {
  ownerUserId: string;
  /** When the server durably accepted it. */
  acceptedAt: Date;
};

export type ClientReportStore = {
  /** Persist one report; an id already stored for this owner is returned unchanged (no dupes). */
  record(
    ownerUserId: string,
    input: ClientReportInput,
  ): Promise<ClientReportRecord>;
  /** The caller's own reports, newest first. */
  list(ownerUserId: string, limit?: number): Promise<ClientReportRecord[]>;
  /** Ids accepted at or after `sinceMs` (for a client that lost its ack and is replaying). */
  acked(ownerUserId: string, sinceMs: number): Promise<string[]>;
};

export const MAX_CLIENT_REPORTS_PAGE = 100;
export const MAX_BREADCRUMBS = 40;
export const MAX_REPORT_MESSAGE = 2000;
export const MAX_REPORT_STACK = 8000;
/** The most ids an ack replay will answer in one call; a client spools far less than this. */
export const MAX_ACK_IDS = 500;

const breadcrumb = z
  .object({
    at: z.number().finite(),
    level: z.string().trim().max(16),
    message: z.string().max(500),
  })
  .strict();

const reportInput = z
  .object({
    id: z.string().trim().min(8).max(120),
    kind: z.enum(["crash", "anr"]),
    message: z.string().trim().min(1).max(MAX_REPORT_MESSAGE),
    stack: z.string().max(MAX_REPORT_STACK).nullish(),
    client: z.string().trim().max(120).nullish(),
    platform: z.string().trim().max(120).nullish(),
    breadcrumbs: z.array(breadcrumb).max(MAX_BREADCRUMBS).optional(),
    occurredAt: z.number().finite().nonnegative(),
  })
  .strict();

/**
 * Scrub a free-text field the same way a shell command is scrubbed, then clamp it to its column.
 *
 * The allowlisted shape already keeps credentials out of the named fields; this catches the one
 * place they can still sneak in - a stack trace or a message that quoted a request.
 */
export function scrubReportText(value: string, max: number): string {
  return scrubCommand(value).slice(0, max);
}

export function createClientReportStore(database: Database): ClientReportStore {
  return {
    async record(ownerUserId, input) {
      const acceptedAt = new Date();
      const row = {
        id: input.id,
        ownerUserId,
        kind: input.kind,
        message: scrubReportText(input.message, MAX_REPORT_MESSAGE),
        stack: input.stack
          ? scrubReportText(input.stack, MAX_REPORT_STACK)
          : null,
        client: input.client ?? null,
        platform: input.platform ?? null,
        breadcrumbs: (input.breadcrumbs ?? []).map((entry) => ({
          at: entry.at,
          level: entry.level.slice(0, 16),
          message: scrubReportText(entry.message, 500),
        })),
        occurredAt: new Date(input.occurredAt),
        acceptedAt,
      };
      const [stored] = await database
        .insert(clientReports)
        .values(row)
        .onConflictDoUpdate({
          // A replayed id is the same report: keep the first acceptance, touch nothing else.
          target: [clientReports.ownerUserId, clientReports.id],
          set: { acceptedAt: clientReports.acceptedAt },
        })
        .returning();
      if (!stored) throw new Error("client-report insert returned no row.");
      return toRecord(stored);
    },
    async list(ownerUserId, limit = 50) {
      const rows = await database
        .select()
        .from(clientReports)
        .where(eq(clientReports.ownerUserId, ownerUserId))
        .orderBy(desc(clientReports.acceptedAt))
        .limit(Math.min(Math.max(limit, 1), MAX_CLIENT_REPORTS_PAGE));
      return rows.map(toRecord);
    },
    async acked(ownerUserId, sinceMs) {
      const rows = await database
        .select({ id: clientReports.id })
        .from(clientReports)
        .where(
          and(
            eq(clientReports.ownerUserId, ownerUserId),
            gte(clientReports.acceptedAt, new Date(sinceMs)),
          ),
        )
        .orderBy(desc(clientReports.acceptedAt))
        .limit(MAX_ACK_IDS);
      return rows.map((row) => row.id);
    },
  };
}

function toRecord(row: typeof clientReports.$inferSelect): ClientReportRecord {
  return {
    id: row.id,
    kind: row.kind as "crash" | "anr",
    message: row.message,
    stack: row.stack,
    client: row.client,
    platform: row.platform,
    breadcrumbs: row.breadcrumbs ?? [],
    occurredAt: row.occurredAt.getTime(),
    ownerUserId: row.ownerUserId,
    acceptedAt: row.acceptedAt,
  };
}

function dto(row: ClientReportRecord) {
  return {
    id: row.id,
    kind: row.kind,
    message: row.message,
    stack: row.stack ?? null,
    client: row.client ?? null,
    platform: row.platform ?? null,
    breadcrumbs: row.breadcrumbs ?? [],
    occurredAt: row.occurredAt,
    acceptedAt: row.acceptedAt.toISOString(),
  };
}

export function createClientReportRoutes(
  store: ClientReportStore,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser, bodyLimit({ maxSize: 64_000 }));

  /** List the caller's own crash/ANR reports, newest first, for the replay viewer. */
  routes.get("/", async (context) => {
    const url = new URL(context.req.url);
    const raw = url.searchParams.get("limit");
    let limit = 50;
    if (raw !== null && raw !== "") {
      const parsed = Number(raw);
      if (
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > MAX_CLIENT_REPORTS_PAGE
      ) {
        return context.json(
          {
            error: `limit must be an integer between 1 and ${MAX_CLIENT_REPORTS_PAGE}.`,
          },
          400,
        );
      }
      limit = parsed;
    }
    const reports = await store.list(context.var.actor.id, limit);
    return context.json({ reports: reports.map(dto) });
  });

  /** Accept one report and acknowledge it. Replaying the same id is idempotent. */
  routes.post("/", async (context) => {
    const raw = await context.req.json().catch(() => null);
    const parsed = reportInput.safeParse(raw);
    if (!parsed.success) {
      return context.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid client report." },
        400,
      );
    }
    const input: ClientReportInput = {
      id: parsed.data.id,
      kind: parsed.data.kind,
      message: parsed.data.message,
      stack: parsed.data.stack ?? null,
      client: parsed.data.client ?? null,
      platform: parsed.data.platform ?? null,
      breadcrumbs: parsed.data.breadcrumbs ?? [],
      occurredAt: parsed.data.occurredAt,
    };
    const stored = await store.record(context.var.actor.id, input);
    return context.json(
      {
        accepted: true,
        id: stored.id,
        acceptedAt: stored.acceptedAt.toISOString(),
      },
      201,
    );
  });

  /**
   * Which of the caller's report ids were durably accepted at or after `since`?
   *
   * A client that spilled a spool, sent it, and lost the response replays its spool and asks this
   * before re-sending: an id in this list is already stored and can be dropped locally.
   */
  routes.get("/acks", async (context) => {
    const url = new URL(context.req.url);
    const raw = url.searchParams.get("since");
    const since = raw === null || raw === "" ? 0 : Number(raw);
    if (!Number.isFinite(since) || since < 0) {
      return context.json(
        { error: "since must be a non-negative number of milliseconds." },
        400,
      );
    }
    const ids = await store.acked(context.var.actor.id, since);
    return context.json({ ids });
  });

  return routes;
}
