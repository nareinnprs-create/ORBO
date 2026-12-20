import type { MiddlewareHandler } from "hono";
import { type AuditStore, recordAuditEvent } from "../audit";
import type { AppVariables } from "../auth/guards";
import { withoutStatement } from "../db/query-failure";

export type RequireUser = MiddlewareHandler<{ Variables: AppVariables }>;

/** Record an audit row when a store exists; never let a trail write break the answer. */
export async function audit(
  store: AuditStore | undefined,
  input: Parameters<typeof recordAuditEvent>[1],
): Promise<void> {
  if (!store) return;
  await recordAuditEvent(store, input).catch(() => undefined);
}

/** Read a JSON body, returning null for anything that is not a JSON object. */
export async function jsonBody(
  request: Request,
): Promise<Record<string, unknown> | null> {
  const body = (await request.json().catch(() => null)) as unknown;
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

/** A short, safe sentence for a 500 from a store or transport fault. */
export function failure(error: unknown): string {
  return withoutStatement(
    error instanceof Error ? error : new Error(String(error)),
  ).slice(0, 300);
}

/** Read an integer query parameter strictly; null when absent, NaN when malformed. */
export function intParam(value: string | null): number | null {
  if (value === null || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : Number.NaN;
}

/** Micro-dollars to USD for display. */
export function microsToUsd(micros: number): number {
  return Math.round(micros) / 1_000_000;
}
