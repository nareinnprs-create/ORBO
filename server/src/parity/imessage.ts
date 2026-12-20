/**
 * G36 - the iMessage / Messages surface.
 *
 * iMessage has no public server API. The only supported way to send one from a Mac is the
 * Messages app, driven locally through AppleScript (`osascript`). So the surface is split in two:
 *
 *   1. THE SERVER (`/api/imessage`), here: a route that records and forwards a message to a
 *      bridge that can actually send it. The bridge is the desktop shell's macOS hook
 *      (`desktop/src-tauri/src/imessage.rs`, invoked as `imessage_send`); a hosted deployment
 *      without that bridge answers `available: false` and every send is refused 503 rather than
 *      queued forever.
 *   2. THE DESKTOP HOOK: present only on macOS and only when `osascript` is found. On Windows or
 *      Linux the Tauri command answers `{ available: false }`, and the server guard treats that
 *      exactly like a deployment without the bridge.
 *
 * The server keeps the last messages in `imessage_messages` so a person can see what was sent
 * (and why a send failed) even after the desktop app is closed. Handles are validated to be a
 * phone number (E.164 or digits) or an email address — never an arbitrary string, because the
 * handle is interpolated into a script on the Mac side.
 */
import { desc, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { Database } from "../db/client";
import { imessageMessages } from "../db/schema/parity";
import { jsonBody } from "./common";

export const MAX_IMESSAGE_TEXT = 4000;
/** Handles are either an email address or a phone number (digits, optional +, spaces, dashes). */
const HANDLE_SHAPE = /^(?:[^\s@]+@[^\s@]+\.[^\s@]+|\+?\d[\d\s-]{5,19})$/;

export class IMessageError extends Error {
  override name = "IMessageError";
}

export function isIMessageHandle(value: string): boolean {
  return value.length <= 200 && HANDLE_SHAPE.test(value.trim());
}

export type IMessageRecord = {
  id: string;
  agentId: string;
  handle: string;
  text: string;
  status: "sent" | "failed" | "unavailable";
  error: string | null;
  createdAt: string;
};

type Row = typeof imessageMessages.$inferSelect;
function toRecord(row: Row): IMessageRecord {
  return {
    id: row.id,
    agentId: row.agentId,
    handle: row.handle,
    text: row.text,
    status: row.status,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * The seam to whatever can actually send an iMessage. On a desktop deployment this forwards to
 * the shell's `imessage_send` command; a deployment without it has no bridge at all. `null`
 * from `send` means the hook answered that Messages is unavailable on this machine.
 */
export type IMessageBridge = {
  send(input: {
    handle: string;
    text: string;
  }): Promise<{ sent: boolean; error?: string } | null>;
};

export type IMessageStore = {
  record(input: {
    ownerUserId: string;
    agentId: string;
    handle: string;
    text: string;
    status: "sent" | "failed" | "unavailable";
    error?: string | null;
  }): Promise<IMessageRecord>;
  list(ownerUserId: string, limit?: number): Promise<IMessageRecord[]>;
};

export function createIMessageStore(database: Database): IMessageStore {
  return {
    async record(input) {
      const [row] = await database
        .insert(imessageMessages)
        .values({
          id: `imessage_${crypto.randomUUID()}`,
          ownerUserId: input.ownerUserId,
          agentId: input.agentId,
          handle: input.handle.trim(),
          text: input.text.slice(0, MAX_IMESSAGE_TEXT),
          status: input.status,
          error: input.error?.slice(0, 400) ?? null,
        })
        .returning();
      if (!row) throw new IMessageError("The message could not be recorded.");
      return toRecord(row);
    },
    async list(ownerUserId, limit = 50) {
      const rows = await database
        .select()
        .from(imessageMessages)
        .where(eq(imessageMessages.ownerUserId, ownerUserId))
        .orderBy(desc(imessageMessages.createdAt))
        .limit(Math.min(Math.max(limit, 1), 200));
      return rows.map(toRecord);
    },
  };
}

export type IMessageRoutesDeps = {
  /** Absent on a deployment that cannot reach a macOS Messages hook. */
  bridge?: IMessageBridge;
  store?: IMessageStore;
  /** Injectable for tests: the host platform the bridge runs on. */
  platform?: string;
};

export function createIMessageRoutes(
  deps: IMessageRoutesDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  const platform = deps.platform ?? process.platform;
  /** The surface exists only with a macOS bridge; anything else is the guarded "unavailable" state. */
  const available = Boolean(deps.bridge && platform === "darwin");
  routes.use("*", requireUser);

  routes.get("/", async (context) => {
    const messages = deps.store
      ? await deps.store.list(context.var.actor.id)
      : [];
    return context.json({
      available,
      platform,
      messages,
    });
  });

  routes.post("/messages", async (context) => {
    if (!available || !deps.bridge) {
      return context.json(
        {
          available: false,
          error:
            "iMessage is not available on this deployment. It needs the ORBO desktop app running on a Mac with Messages signed in.",
        },
        503,
      );
    }
    const body = await jsonBody(context.req.raw);
    const handle = typeof body?.handle === "string" ? body.handle.trim() : "";
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const agentId =
      typeof body?.agentId === "string" ? body.agentId.trim() : "";
    if (!isIMessageHandle(handle)) {
      return context.json(
        { error: "A handle must be a phone number or an email address." },
        400,
      );
    }
    if (!text || text.length > MAX_IMESSAGE_TEXT) {
      return context.json(
        {
          error: `A message needs text of at most ${MAX_IMESSAGE_TEXT} characters.`,
        },
        400,
      );
    }
    if (!agentId || agentId.length > 200) {
      return context.json(
        { error: "Choose the Bot that should send the message." },
        400,
      );
    }
    let outcome: { sent: boolean; error?: string } | null;
    try {
      outcome = await deps.bridge.send({ handle, text });
    } catch {
      outcome = {
        sent: false,
        error: "The Messages hook could not be reached.",
      };
    }
    if (outcome === null) {
      // The Mac's hook answered that Messages is unavailable (not signed in, no osascript).
      if (deps.store) {
        await deps.store.record({
          ownerUserId: context.var.actor.id,
          agentId,
          handle,
          text,
          status: "unavailable",
          error: "Messages is not available on this Mac.",
        });
      }
      return context.json(
        {
          available: false,
          error:
            "Messages is not available on this Mac. Open Messages and sign in, then try again.",
        },
        503,
      );
    }
    if (!outcome.sent) {
      if (deps.store) {
        await deps.store.record({
          ownerUserId: context.var.actor.id,
          agentId,
          handle,
          text,
          status: "failed",
          error: outcome.error ?? "The message could not be sent.",
        });
      }
      return context.json(
        { error: outcome.error ?? "The message could not be sent." },
        502,
      );
    }
    const recorded = deps.store
      ? await deps.store.record({
          ownerUserId: context.var.actor.id,
          agentId,
          handle,
          text,
          status: "sent",
        })
      : null;
    return context.json({ sent: true, message: recorded }, 201);
  });

  return routes;
}
