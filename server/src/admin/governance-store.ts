/**
 * Wave 4 admin data: the roster, policy acceptance, DSR records, usage metering and model prices.
 *
 * Kept beside the enterprise store (which owns capabilities, settings and network policy) rather
 * than growing it, so each screen's queries stay readable and the enterprise snapshot is untouched.
 * Every method reads or writes fresh rows; nothing here is cached across replicas.
 */
import { and, asc, count, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  dataSubjectRequests,
  modelPrices,
  onboardingPolicies,
  policyAcceptances,
  rosterEntries,
  usageMetering,
  users,
} from "../db/schema";

export type RosterEntry = {
  email: string;
  name: string | null;
  groupName: string | null;
  addedBy: string;
  acceptedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PolicyAcceptance = {
  policyVersion: string;
  acceptedAt: string;
};

export type UsageSummaryRow = {
  userId: string | null;
  email: string | null;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
};

export type UsageTotals = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
};

export type ModelPrice = {
  model: string;
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
};

const DEFAULT_POLICY_KEY = "policy";
/** The current version when an administrator has not set one: nothing is asked of people. */
export const POLICY_VERSION_NONE = "";

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function iso(value: Date | null | undefined) {
  return value ? value.toISOString() : null;
}

export function createGovernanceStore(database: Database) {
  return {
    /* ---------------------------------- roster ---------------------------------- */

    async roster(): Promise<RosterEntry[]> {
      const rows = await database
        .select()
        .from(rosterEntries)
        .orderBy(asc(rosterEntries.email));
      return rows.map((row) => ({
        email: row.email,
        name: row.name,
        groupName: row.groupName,
        addedBy: row.addedBy,
        acceptedAt: iso(row.acceptedAt),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      }));
    },

    /** Add or update one address. Re-adding an address keeps the acceptance it already earned. */
    async upsertRoster(
      entries: {
        email: string;
        name?: string | null;
        groupName?: string | null;
      }[],
      addedBy: string,
    ): Promise<number> {
      if (entries.length === 0) return 0;
      await database.transaction(async (tx) => {
        for (const entry of entries) {
          const email = normalizeEmail(entry.email);
          if (!email) continue;
          await tx
            .insert(rosterEntries)
            .values({
              email,
              name: entry.name?.trim() || null,
              groupName: entry.groupName?.trim() || null,
              addedBy,
            })
            .onConflictDoUpdate({
              target: rosterEntries.email,
              set: {
                ...(entry.name !== undefined
                  ? { name: entry.name?.trim() || null }
                  : {}),
                ...(entry.groupName !== undefined
                  ? { groupName: entry.groupName?.trim() || null }
                  : {}),
                addedBy,
                updatedAt: new Date(),
              },
            });
        }
      });
      return entries.filter((entry) => normalizeEmail(entry.email)).length;
    },

    async removeRoster(email: string): Promise<boolean> {
      const removed = await database
        .delete(rosterEntries)
        .where(eq(rosterEntries.email, normalizeEmail(email)))
        .returning({ email: rosterEntries.email });
      return removed.length > 0;
    },

    async rosterFor(email: string) {
      const [row] = await database
        .select()
        .from(rosterEntries)
        .where(eq(rosterEntries.email, normalizeEmail(email)))
        .limit(1);
      return row;
    },

    /**
     * Mark that a rostered address has now signed in and accepted the roster.
     *
     * Idempotent: the first timestamp wins, the same rule onboarding uses. Also folds the roster's
     * assigned group into `users.groups` once, without touching groups SCIM already wrote.
     */
    async markRosterAccepted(email: string, userId: string): Promise<void> {
      const normalized = normalizeEmail(email);
      const entry = await this.rosterFor(normalized);
      if (!entry) return;
      if (!entry.acceptedAt) {
        await database
          .update(rosterEntries)
          .set({ acceptedAt: new Date(), updatedAt: new Date() })
          .where(
            and(
              eq(rosterEntries.email, normalized),
              isNull(rosterEntries.acceptedAt),
            ),
          );
      }
      if (entry.groupName) {
        await database
          .update(users)
          .set({
            groups: sql`array(select distinct unnest(${users.groups} || array[${entry.groupName}]::text[]))`,
            updatedAt: new Date(),
          })
          .where(eq(users.id, userId));
      }
    },

    /* -------------------------------- policies -------------------------------- */

    async currentPolicy(): Promise<{
      version: string;
      body: string;
      updatedAt: string | null;
    }> {
      const [row] = await database
        .select()
        .from(onboardingPolicies)
        .where(eq(onboardingPolicies.key, DEFAULT_POLICY_KEY))
        .limit(1);
      return {
        version: row?.version ?? POLICY_VERSION_NONE,
        body: row?.body ?? "",
        updatedAt: iso(row?.updatedAt),
      };
    },

    async setPolicy(
      version: string,
      body: string,
      by: string,
    ): Promise<{ version: string; body: string }> {
      const trimmed = version.trim();
      await database
        .insert(onboardingPolicies)
        .values({
          key: DEFAULT_POLICY_KEY,
          version: trimmed,
          body,
          updatedBy: by,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: onboardingPolicies.key,
          set: { version: trimmed, body, updatedBy: by, updatedAt: new Date() },
        });
      return { version: trimmed, body };
    },

    async acceptanceFor(userId: string): Promise<PolicyAcceptance | null> {
      const [row] = await database
        .select({
          policyVersion: policyAcceptances.policyVersion,
          acceptedAt: policyAcceptances.acceptedAt,
        })
        .from(policyAcceptances)
        .where(eq(policyAcceptances.userId, userId))
        .orderBy(desc(policyAcceptances.acceptedAt))
        .limit(1);
      return row
        ? {
            policyVersion: row.policyVersion,
            acceptedAt: row.acceptedAt.toISOString(),
          }
        : null;
    },

    /** Record that a person accepted the current version. Returns the stored timestamp. */
    async acceptPolicy(
      userId: string,
      version: string,
    ): Promise<PolicyAcceptance> {
      const [row] = await database
        .insert(policyAcceptances)
        .values({ userId, policyVersion: version })
        .onConflictDoUpdate({
          target: [policyAcceptances.userId, policyAcceptances.policyVersion],
          set: { acceptedAt: new Date() },
        })
        .returning({
          policyVersion: policyAcceptances.policyVersion,
          acceptedAt: policyAcceptances.acceptedAt,
        });
      return {
        policyVersion: row?.policyVersion,
        acceptedAt: row?.acceptedAt.toISOString(),
      };
    },

    /** Everyone who has accepted the current version, and who has not. */
    async acceptanceReport(version: string): Promise<{
      accepted: { userId: string; email: string; acceptedAt: string }[];
      pending: { userId: string; email: string }[];
    }> {
      const rows = await database
        .select({
          userId: users.id,
          email: users.email,
          acceptedAt: policyAcceptances.acceptedAt,
        })
        .from(users)
        .leftJoin(
          policyAcceptances,
          and(
            eq(policyAcceptances.userId, users.id),
            eq(policyAcceptances.policyVersion, version),
          ),
        )
        .orderBy(asc(users.email));
      const accepted: {
        userId: string;
        email: string;
        acceptedAt: string;
      }[] = [];
      const pending: { userId: string; email: string }[] = [];
      for (const row of rows) {
        if (row.acceptedAt) {
          accepted.push({
            userId: row.userId,
            email: row.email,
            acceptedAt: row.acceptedAt.toISOString(),
          });
        } else {
          pending.push({ userId: row.userId, email: row.email });
        }
      }
      return { accepted, pending };
    },

    /* ------------------------------ DSR records ------------------------------ */

    async recordDsr(input: {
      userId: string;
      email: string;
      kind: "export" | "deletion";
      requestedBy: string;
      summary: Record<string, unknown>;
      status?: "completed" | "blocked";
    }): Promise<{ id: string; createdAt: string }> {
      const [row] = await database
        .insert(dataSubjectRequests)
        .values({
          userId: input.userId,
          email: input.email,
          kind: input.kind,
          requestedBy: input.requestedBy,
          summary: input.summary,
          status: input.status ?? "completed",
        })
        .returning({
          id: dataSubjectRequests.id,
          createdAt: dataSubjectRequests.createdAt,
        });
      return { id: row?.id, createdAt: row?.createdAt.toISOString() };
    },

    async dsrHistory(userId: string) {
      const rows = await database
        .select()
        .from(dataSubjectRequests)
        .where(eq(dataSubjectRequests.userId, userId))
        .orderBy(desc(dataSubjectRequests.createdAt));
      return rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        requestedBy: row.requestedBy,
        summary: row.summary,
        createdAt: row.createdAt.toISOString(),
      }));
    },

    /* --------------------------- usage + cost metering --------------------------- */

    async prices(): Promise<ModelPrice[]> {
      const rows = await database
        .select()
        .from(modelPrices)
        .orderBy(asc(modelPrices.model));
      return rows.map((row) => ({
        model: row.model,
        inputMicrosPerMillion: row.inputMicrosPerMillion,
        outputMicrosPerMillion: row.outputMicrosPerMillion,
      }));
    },

    async setPrice(price: ModelPrice, by: string): Promise<ModelPrice> {
      await database
        .insert(modelPrices)
        .values({
          model: price.model,
          inputMicrosPerMillion: price.inputMicrosPerMillion,
          outputMicrosPerMillion: price.outputMicrosPerMillion,
          updatedBy: by,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: modelPrices.model,
          set: {
            inputMicrosPerMillion: price.inputMicrosPerMillion,
            outputMicrosPerMillion: price.outputMicrosPerMillion,
            updatedBy: by,
            updatedAt: new Date(),
          },
        });
      return price;
    },

    /**
     * Record one model call's tokens. The cost is computed from the price table here, at the
     * moment the call is recorded, so a later price change does not rewrite history and an
     * unpriced model records cost 0 rather than guessing.
     */
    async recordUsage(input: {
      userId?: string | null;
      agentId?: string | null;
      threadId?: string | null;
      runId?: string | null;
      model: string;
      inputTokens: number;
      outputTokens: number;
    }): Promise<{ costMicros: number }> {
      const inputTokens = Math.max(0, Math.trunc(input.inputTokens));
      const outputTokens = Math.max(0, Math.trunc(input.outputTokens));
      const [price] = await database
        .select()
        .from(modelPrices)
        .where(eq(modelPrices.model, input.model))
        .limit(1);
      // micros = tokens * micros-per-million / 1_000_000, rounded to the nearest micro.
      const costMicros = price
        ? Math.round(
            (inputTokens * price.inputMicrosPerMillion +
              outputTokens * price.outputMicrosPerMillion) /
              1_000_000,
          )
        : 0;
      await database.insert(usageMetering).values({
        userId: input.userId ?? null,
        agentId: input.agentId ?? null,
        threadId: input.threadId ?? null,
        runId: input.runId ?? null,
        model: input.model,
        inputTokens,
        outputTokens,
        costMicros,
      });
      return { costMicros };
    },

    async usageSummary(options: { days: number; userId?: string }): Promise<{
      days: number;
      totals: UsageTotals;
      byUser: UsageSummaryRow[];
      byModel: UsageSummaryRow[];
      byBot: {
        agentId: string;
        calls: number;
        inputTokens: number;
        outputTokens: number;
        costMicros: number;
      }[];
    }> {
      const days = Math.min(Math.max(Math.trunc(options.days), 1), 365);
      const since = new Date(Date.now() - days * 86_400_000);
      const conditions = [gt(usageMetering.createdAt, since)];
      if (options.userId) {
        conditions.push(eq(usageMetering.userId, options.userId));
      }
      const where = and(...conditions);
      const byBotRows = await database
        .select({
          agentId: usageMetering.agentId,
          calls: count().mapWith(Number),
          inputTokens: sql<number>`coalesce(sum(${usageMetering.inputTokens}), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(${usageMetering.outputTokens}), 0)::int`,
          costMicros: sql<number>`coalesce(sum(${usageMetering.costMicros}), 0)::bigint`,
        })
        .from(usageMetering)
        .where(where)
        .groupBy(usageMetering.agentId)
        .orderBy(sql`coalesce(sum(${usageMetering.costMicros}), 0) desc`);
      const [totals] = await database
        .select({
          calls: count().mapWith(Number),
          inputTokens: sql<number>`coalesce(sum(${usageMetering.inputTokens}), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(${usageMetering.outputTokens}), 0)::int`,
          costMicros: sql<number>`coalesce(sum(${usageMetering.costMicros}), 0)::bigint`,
        })
        .from(usageMetering)
        .where(where);
      const byUserRows = await database
        .select({
          userId: usageMetering.userId,
          email: users.email,
          model: usageMetering.model,
          calls: count().mapWith(Number),
          inputTokens: sql<number>`coalesce(sum(${usageMetering.inputTokens}), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(${usageMetering.outputTokens}), 0)::int`,
          costMicros: sql<number>`coalesce(sum(${usageMetering.costMicros}), 0)::bigint`,
        })
        .from(usageMetering)
        .leftJoin(users, eq(users.id, usageMetering.userId))
        .where(where)
        .groupBy(usageMetering.userId, users.email, usageMetering.model)
        .orderBy(sql`coalesce(sum(${usageMetering.costMicros}), 0) desc`);
      const byModelRows = await database
        .select({
          model: usageMetering.model,
          calls: count().mapWith(Number),
          inputTokens: sql<number>`coalesce(sum(${usageMetering.inputTokens}), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(${usageMetering.outputTokens}), 0)::int`,
          costMicros: sql<number>`coalesce(sum(${usageMetering.costMicros}), 0)::bigint`,
        })
        .from(usageMetering)
        .where(where)
        .groupBy(usageMetering.model)
        .orderBy(sql`coalesce(sum(${usageMetering.costMicros}), 0) desc`);
      return {
        days,
        totals: totals
          ? {
              calls: Number(totals.calls),
              inputTokens: Number(totals.inputTokens),
              outputTokens: Number(totals.outputTokens),
              costMicros: Number(totals.costMicros),
            }
          : { calls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 },
        byUser: byUserRows.map((row) => ({
          userId: row.userId,
          email: row.email,
          model: row.model,
          calls: Number(row.calls),
          inputTokens: Number(row.inputTokens),
          outputTokens: Number(row.outputTokens),
          costMicros: Number(row.costMicros),
        })),
        byModel: byModelRows.map((row) => ({
          userId: null,
          email: null,
          model: row.model,
          calls: Number(row.calls),
          inputTokens: Number(row.inputTokens),
          outputTokens: Number(row.outputTokens),
          costMicros: Number(row.costMicros),
        })),
        byBot: byBotRows.map((row) => ({
          agentId: row.agentId ?? "unknown",
          calls: Number(row.calls),
          inputTokens: Number(row.inputTokens),
          outputTokens: Number(row.outputTokens),
          costMicros: Number(row.costMicros),
        })),
      };
    },
  };
}

export type GovernanceStore = ReturnType<typeof createGovernanceStore>;
