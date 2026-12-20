/**
 * G31 - the automation model class and fatigue/backoff health for routine runs.
 *
 * Routine runs are headless, unattended automations. They are routed under the `automation` model
 * class (see `model_routes`, task class `automation`) and their reliability is tracked per routine
 * in `automation_health`: consecutive failures, the fatigue switch-off, and a backoff delay that
 * grows with each consecutive failure so a dead integration is not hammered every firing.
 *
 * The fatigue rule itself already lives in the routine runner (`FATIGUE_LIMIT`, switching the
 * routine off). This module is the record and the arithmetic behind it, kept pure so it is tested
 * without a database or a clock, plus the store the runner and the metrics route share.
 */
import { desc, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { automationHealth } from "../db/schema/parity";

/** The model class every routine run is routed under. */
export const AUTOMATION_MODEL_CLASS = "automation" as const;

/** Consecutive failed firings after which a routine stops being fired at all. */
export const AUTOMATION_FATIGUE_LIMIT = 10;

/** The longest wait between firings a failing routine gets, in minutes. */
export const MAX_BACKOFF_MINUTES = 60;

/**
 * The wait before the next firing after `failures` consecutive failures, in minutes: none while
 * the routine is healthy, then 1, 2, 4, 8, ... capped at an hour. `2^n` is the same curve the
 * watch fan-out uses; a failure count of zero or less is no backoff at all.
 */
export function backoffMinutesFor(failures: number): number {
  if (!Number.isFinite(failures) || failures <= 0) return 0;
  return Math.min(MAX_BACKOFF_MINUTES, 2 ** Math.min(failures - 1, 30));
}

export type AutomationHealth = {
  routineId: string;
  ownerUserId: string;
  agentId: string;
  modelClass: string;
  consecutiveFailures: number;
  totalFailures: number;
  totalSucceeded: number;
  backoffMinutes: number;
  fatiguedAt: string | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
};

/** The deployment-level numbers the fatigue metric reports, across every automation. */
export type AutomationMetrics = {
  modelClass: typeof AUTOMATION_MODEL_CLASS;
  routines: number;
  failing: number;
  fatigued: number;
  consecutiveFailures: number;
  totalFailures: number;
  totalSucceeded: number;
  /** Failures per attempt across every automation, 0 when nothing has run yet. */
  failureRate: number;
};

export function summarizeAutomationHealth(
  rows: readonly Pick<
    AutomationHealth,
    "consecutiveFailures" | "totalFailures" | "totalSucceeded" | "fatiguedAt"
  >[],
): AutomationMetrics {
  const totalFailures = rows.reduce((sum, row) => sum + row.totalFailures, 0);
  const totalSucceeded = rows.reduce((sum, row) => sum + row.totalSucceeded, 0);
  const attempts = totalFailures + totalSucceeded;
  return {
    modelClass: AUTOMATION_MODEL_CLASS,
    routines: rows.length,
    failing: rows.filter((row) => row.consecutiveFailures > 0).length,
    fatigued: rows.filter((row) => row.fatiguedAt !== null).length,
    consecutiveFailures: rows.reduce(
      (sum, row) => sum + row.consecutiveFailures,
      0,
    ),
    totalFailures,
    totalSucceeded,
    failureRate: attempts === 0 ? 0 : totalFailures / attempts,
  };
}

export type AutomationHealthStore = {
  /** Record a failed firing: the streak grows, the backoff follows it, and at the limit it fatigues. */
  recordFailure(input: {
    routineId: string;
    ownerUserId: string;
    agentId: string;
    at?: Date;
  }): Promise<{
    consecutiveFailures: number;
    backoffMinutes: number;
    fatigued: boolean;
  }>;
  /** Record a successful firing: the streak and the backoff reset to zero. */
  recordSuccess(input: {
    routineId: string;
    ownerUserId: string;
    agentId: string;
  }): Promise<void>;
  /** One routine's health, or null when it has never run. */
  get(routineId: string): Promise<AutomationHealth | null>;
  /** Every routine's health, newest activity first. */
  list(limit?: number): Promise<AutomationHealth[]>;
};

type Row = typeof automationHealth.$inferSelect;
function toHealth(row: Row): AutomationHealth {
  return {
    routineId: row.routineId,
    ownerUserId: row.ownerUserId,
    agentId: row.agentId,
    modelClass: row.modelClass,
    consecutiveFailures: row.consecutiveFailures,
    totalFailures: row.totalFailures,
    totalSucceeded: row.totalSucceeded,
    backoffMinutes: row.backoffMinutes,
    fatiguedAt: row.fatiguedAt?.toISOString() ?? null,
    lastFailureAt: row.lastFailureAt?.toISOString() ?? null,
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
  };
}

export function createAutomationHealthStore(
  database: Database,
): AutomationHealthStore {
  return {
    async recordFailure(input) {
      const at = input.at ?? new Date();
      const [row] = await database
        .insert(automationHealth)
        .values({
          routineId: input.routineId,
          ownerUserId: input.ownerUserId,
          agentId: input.agentId,
          modelClass: AUTOMATION_MODEL_CLASS,
          consecutiveFailures: 1,
          totalFailures: 1,
          backoffMinutes: backoffMinutesFor(1),
          lastFailureAt: at,
          updatedAt: at,
        })
        .onConflictDoUpdate({
          target: automationHealth.routineId,
          set: {
            consecutiveFailures: sql`${automationHealth.consecutiveFailures} + 1`,
            totalFailures: sql`${automationHealth.totalFailures} + 1`,
            // Postgres evaluates SET expressions against the pre-update row, so the streak here is
            // the count BEFORE this failure: backoff is 2^(streak) capped, i.e. 1,2,4,… for the
            // first, second, third failure — matching backoffMinutesFor(consecutiveFailures).
            backoffMinutes: sql`least(${MAX_BACKOFF_MINUTES}, power(2, least(${automationHealth.consecutiveFailures}, 30)))::int`,
            lastFailureAt: at,
            updatedAt: at,
          },
        })
        .returning();
      if (!row) throw new Error("Automation health could not be recorded.");
      const fatigued = row.consecutiveFailures >= AUTOMATION_FATIGUE_LIMIT;
      if (fatigued && row.fatiguedAt === null) {
        await database
          .update(automationHealth)
          .set({ fatiguedAt: at })
          .where(eq(automationHealth.routineId, input.routineId));
      }
      return {
        consecutiveFailures: row.consecutiveFailures,
        backoffMinutes: row.backoffMinutes,
        fatigued,
      };
    },
    async recordSuccess(input) {
      const at = new Date();
      await database
        .insert(automationHealth)
        .values({
          routineId: input.routineId,
          ownerUserId: input.ownerUserId,
          agentId: input.agentId,
          modelClass: AUTOMATION_MODEL_CLASS,
          totalSucceeded: 1,
          lastSuccessAt: at,
          updatedAt: at,
        })
        .onConflictDoUpdate({
          target: automationHealth.routineId,
          set: {
            consecutiveFailures: 0,
            backoffMinutes: 0,
            totalSucceeded: sql`${automationHealth.totalSucceeded} + 1`,
            lastSuccessAt: at,
            updatedAt: at,
          },
        });
    },
    async get(routineId) {
      const [row] = await database
        .select()
        .from(automationHealth)
        .where(eq(automationHealth.routineId, routineId))
        .limit(1);
      return row ? toHealth(row) : null;
    },
    async list(limit = 100) {
      const rows = await database
        .select()
        .from(automationHealth)
        .orderBy(desc(automationHealth.updatedAt))
        .limit(Math.min(Math.max(limit, 1), 500));
      return rows.map(toHealth);
    },
  };
}

/** Health for one routine that has never run is a zeroed row, so callers need no null branch. */
export function emptyAutomationHealth(input: {
  routineId: string;
  ownerUserId: string;
  agentId: string;
}): AutomationHealth {
  return {
    routineId: input.routineId,
    ownerUserId: input.ownerUserId,
    agentId: input.agentId,
    modelClass: AUTOMATION_MODEL_CLASS,
    consecutiveFailures: 0,
    totalFailures: 0,
    totalSucceeded: 0,
    backoffMinutes: 0,
    fatiguedAt: null,
    lastFailureAt: null,
    lastSuccessAt: null,
  };
}
