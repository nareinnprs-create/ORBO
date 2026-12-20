/**
 * G11 - local computer use on the user's desktop.
 *
 * A Bot with a hosted browser has no permission to touch the machine the person is sitting at. This
 * module is the separate opt-in gate for that: per-user state (`localComputerUse` in the schema),
 * read by the server before any local action is forwarded to the desktop sidecar. The sidecar
 * itself (in the desktop app) drives the local UI; the server only brokers the opt-in and the
 * audited requests.
 *
 * Fail closed: absent a row, or with the sidecar disconnected, local use is off.
 */
import { eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { localComputerUse } from "../db/schema/computer";

export type LocalUseState = {
  enabled: boolean;
  enabledAt: string | null;
};

export const LOCAL_USE_OFF: LocalUseState = { enabled: false, enabledAt: null };

export type LocalUseStore = {
  get(ownerUserId: string): Promise<LocalUseState>;
  set(ownerUserId: string, enabled: boolean): Promise<LocalUseState>;
};

export function createLocalUseStore(database: Database): LocalUseStore {
  return {
    async get(ownerUserId) {
      const [row] = await database
        .select()
        .from(localComputerUse)
        .where(eq(localComputerUse.ownerUserId, ownerUserId))
        .limit(1);
      return row
        ? {
            enabled: row.enabled,
            enabledAt: row.enabledAt ? row.enabledAt.toISOString() : null,
          }
        : { ...LOCAL_USE_OFF };
    },
    async set(ownerUserId, enabled) {
      const now = new Date();
      const [row] = await database
        .insert(localComputerUse)
        .values({
          ownerUserId,
          enabled,
          enabledAt: enabled ? now : null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: localComputerUse.ownerUserId,
          set: { enabled, enabledAt: enabled ? now : null, updatedAt: now },
        })
        .returning();
      if (!row)
        throw new Error("The local computer-use setting could not be saved.");
      return {
        enabled: row.enabled,
        enabledAt: row.enabledAt ? row.enabledAt.toISOString() : null,
      };
    },
  };
}

/** A local action the Bot asks the desktop sidecar to perform. Coordinates are screen pixels. */
export type LocalAction =
  | { kind: "click"; x: number; y: number }
  | { kind: "type"; text: string }
  | { kind: "key"; key: string }
  | { kind: "scroll"; deltaY?: number };

export function parseLocalAction(value: unknown): LocalAction | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "click") {
    return typeof record.x === "number" &&
      Number.isFinite(record.x) &&
      typeof record.y === "number" &&
      Number.isFinite(record.y)
      ? { kind: "click", x: record.x, y: record.y }
      : null;
  }
  if (record.kind === "type")
    return typeof record.text === "string" && record.text
      ? { kind: "type", text: record.text }
      : null;
  if (record.kind === "key")
    return typeof record.key === "string" && record.key
      ? { kind: "key", key: record.key }
      : null;
  if (record.kind === "scroll") {
    const delta = record.deltaY;
    return delta === undefined ||
      (typeof delta === "number" && Number.isFinite(delta))
      ? {
          kind: "scroll",
          ...(typeof delta === "number" ? { deltaY: delta } : {}),
        }
      : null;
  }
  return null;
}

/**
 * The sidecar seam: where a local action is sent when the desktop app is connected. Absent means
 * the desktop is offline, and every local action is refused.
 */
export type LocalSidecar = (action: LocalAction) => Promise<unknown>;

export async function performLocalAction(input: {
  enabled: boolean;
  sidecar: LocalSidecar | null;
  action: LocalAction;
}): Promise<
  | { ok: true; result: unknown }
  | { ok: false; status: 403 | 503; error: string }
> {
  if (!input.enabled)
    return {
      ok: false,
      status: 403,
      error:
        "Local computer use is off. Turn it on in Settings before a Bot may drive this desktop.",
    };
  if (!input.sidecar)
    return {
      ok: false,
      status: 503,
      error:
        "The ORBO desktop app is not connected, so local computer use is unavailable.",
    };
  return { ok: true, result: await input.sidecar(input.action) };
}
