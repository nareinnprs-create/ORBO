/**
 * G37/G38 - enterprise seats, spend caps, trial grants, service accounts and org policy.
 *
 * Every method reads or writes fresh rows (no cache across replicas). Usage figures come from
 * `governance-store.usageSummary`, which reads `usage_metering` priced from `model_prices`; nothing
 * here invents a cost. A subject is the organization (`org`, id `""`) or one person (`user`, id).
 */
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { hashCallbackToken, mintCallbackToken } from "../agents/callback-token";
import type { Database } from "../db/client";
import {
  orgPolicies,
  seatAssignments,
  serviceAccounts,
  spendCaps,
  trialGrants,
  users,
} from "../db/schema";

export type SubjectKind = "org" | "user";
export type Subject = { kind: SubjectKind; id: string };

export type TrialGrant = {
  id: string;
  subjectKind: SubjectKind;
  subjectId: string;
  seats: number;
  spendLimitMicros: number | null;
  expiresAt: string;
  grantedBy: string | null;
  createdAt: string;
};

export type ServiceAccount = {
  id: string;
  name: string;
  description: string | null;
  ownerUserId: string | null;
  tokenPrefix: string;
  scopes: string[];
  enabled: boolean;
  createdBy: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};

/**
 * What a service account token may do. `read`/`write`/`bots`/`admin` predate the G38 extension;
 * `research` lets it call the research API (`/api/research`), and `tools` lets it call the agent
 * tool-callback route (`/api/agent-tools/call`) on behalf of a signed run. Each route checks the
 * one scope it needs, never a person's role.
 */
export const SERVICE_ACCOUNT_SCOPES = [
  "read",
  "write",
  "bots",
  "research",
  "tools",
  "admin",
] as const;
export type ServiceAccountScope = (typeof SERVICE_ACCOUNT_SCOPES)[number];
export function isServiceAccountScope(
  value: unknown,
): value is ServiceAccountScope {
  return (
    typeof value === "string" &&
    (SERVICE_ACCOUNT_SCOPES as readonly string[]).includes(value)
  );
}

export const ORG_POLICY_DEFAULTS = {
  /** When true, public sharing (public Bots, public pages) is refused. */
  publicShareRestricted: false,
  /** When true, enterprise/team features are on (team Bots, shared apps, groups). */
  enterpriseTeamFeatures: true,
} as const;
export type OrgPolicyKey = keyof typeof ORG_POLICY_DEFAULTS;

const POLICY_KEYS: Record<OrgPolicyKey, string> = {
  publicShareRestricted: "public_share_restricted",
  enterpriseTeamFeatures: "enterprise_team_features",
};

export function createEnterpriseSettingsStore(database: Database) {
  const subjectId = (subject: Subject) =>
    subject.kind === "org" ? "" : subject.id;

  const seatCount = async (subject: Subject): Promise<number> => {
    const [row] = await database
      .select({ seats: seatAssignments.seats })
      .from(seatAssignments)
      .where(
        and(
          eq(seatAssignments.subjectKind, subject.kind),
          eq(seatAssignments.subjectId, subjectId(subject)),
        ),
      )
      .limit(1);
    return row?.seats ?? 0;
  };

  const spendCap = async (subject: Subject): Promise<number | null> => {
    const [row] = await database
      .select({ limit: spendCaps.limitMicros })
      .from(spendCaps)
      .where(
        and(
          eq(spendCaps.subjectKind, subject.kind),
          eq(spendCaps.subjectId, subjectId(subject)),
        ),
      )
      .limit(1);
    return row?.limit ?? null;
  };

  const activeTrial = async (
    subject: Subject,
    now = new Date(),
  ): Promise<TrialGrant | null> => {
    const [row] = await database
      .select()
      .from(trialGrants)
      .where(
        and(
          eq(trialGrants.subjectKind, subject.kind),
          eq(trialGrants.subjectId, subjectId(subject)),
          isNull(trialGrants.revokedAt),
          gt(trialGrants.expiresAt, now),
        ),
      )
      .orderBy(desc(trialGrants.expiresAt))
      .limit(1);
    return row ? mapTrial(row) : null;
  };

  return {
    /* --------------------------------- seats --------------------------------- */

    seatCount,

    async setSeatCount(
      subject: Subject,
      seats: number,
      by: string,
    ): Promise<number> {
      const value = Math.max(0, Math.trunc(seats));
      const id = subjectId(subject);
      await database
        .insert(seatAssignments)
        .values({
          subjectKind: subject.kind,
          subjectId: id,
          seats: value,
          updatedBy: by,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [seatAssignments.subjectKind, seatAssignments.subjectId],
          set: { seats: value, updatedBy: by, updatedAt: new Date() },
        });
      return value;
    },

    /* ------------------------------- spend caps ------------------------------- */

    spendCap,

    async setSpendCap(
      subject: Subject,
      limitMicros: number | null,
      by: string,
    ): Promise<number | null> {
      const value =
        limitMicros === null ? null : Math.max(0, Math.trunc(limitMicros));
      await database
        .insert(spendCaps)
        .values({
          subjectKind: subject.kind,
          subjectId: subjectId(subject),
          limitMicros: value,
          updatedBy: by,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [spendCaps.subjectKind, spendCaps.subjectId],
          set: { limitMicros: value, updatedBy: by, updatedAt: new Date() },
        });
      return value;
    },

    /* ----------------------------- trial grants ----------------------------- */

    activeTrial,

    async grantTrial(input: {
      subject: Subject;
      seats: number;
      spendLimitMicros: number | null;
      expiresAt: Date;
      grantedBy: string;
    }): Promise<TrialGrant> {
      const [row] = await database
        .insert(trialGrants)
        .values({
          id: crypto.randomUUID(),
          subjectKind: input.subject.kind,
          subjectId: subjectId(input.subject),
          seats: Math.max(0, Math.trunc(input.seats)),
          spendLimitMicros: input.spendLimitMicros,
          expiresAt: input.expiresAt,
          grantedBy: input.grantedBy,
        })
        .returning();
      if (!row) throw new Error("trial grant insert returned no row.");
      return mapTrial(row);
    },

    async revokeTrial(id: string, by: string): Promise<boolean> {
      void by;
      const removed = await database
        .update(trialGrants)
        .set({ revokedAt: new Date() })
        .where(and(eq(trialGrants.id, id), isNull(trialGrants.revokedAt)))
        .returning({ id: trialGrants.id });
      return removed.length > 0;
    },

    async listTrials(): Promise<TrialGrant[]> {
      const rows = await database
        .select()
        .from(trialGrants)
        .orderBy(desc(trialGrants.createdAt))
        .limit(200);
      return rows.map(mapTrial);
    },

    /**
     * What applies to a subject right now: an explicit seat/cap row wins, otherwise an active
     * trial's grant stands in. Effective values are what the UI shows and the cap check enforces.
     */
    async effective(
      subject: Subject,
      now = new Date(),
    ): Promise<{
      seats: number;
      spendCapMicros: number | null;
      trial: TrialGrant | null;
    }> {
      const explicitSeats = await seatCount(subject);
      const explicitCap = await spendCap(subject);
      const trial = await activeTrial(subject, now);
      // Explicit wins over a trial's grant; a trial only stands in where nothing was set.
      return {
        seats: explicitSeats > 0 ? explicitSeats : (trial?.seats ?? 0),
        spendCapMicros:
          explicitCap !== null
            ? explicitCap
            : (trial?.spendLimitMicros ?? null),
        trial,
      };
    },

    /** How many people have signed in (the seat-consuming population). */
    async seatUsage(): Promise<number> {
      const [row] = await database
        .select({ people: sql<number>`count(*)::int` })
        .from(users)
        .where(sql`${users.lastSignedInAt} is not null`);
      return Number(row?.people ?? 0);
    },

    /* ---------------------------- service accounts ---------------------------- */

    async listServiceAccounts(): Promise<ServiceAccount[]> {
      const rows = await database
        .select()
        .from(serviceAccounts)
        .orderBy(desc(serviceAccounts.createdAt));
      return rows.map(mapServiceAccount);
    },

    /** Create a non-human actor. The token is returned once and never stored in the clear. */
    async createServiceAccount(input: {
      name: string;
      description?: string | null;
      ownerUserId?: string | null;
      scopes: ServiceAccountScope[];
      createdBy: string;
    }): Promise<{ account: ServiceAccount; token: string }> {
      const token = mintCallbackToken();
      const hash = hashCallbackToken(token);
      const [row] = await database
        .insert(serviceAccounts)
        .values({
          id: crypto.randomUUID(),
          name: input.name.trim(),
          description: input.description?.trim() || null,
          ownerUserId: input.ownerUserId ?? null,
          tokenHash: hash,
          tokenPrefix: token.slice(0, 14),
          scopes: input.scopes.length > 0 ? input.scopes : ["read"],
          enabled: true,
          createdBy: input.createdBy,
        })
        .returning();
      if (!row) throw new Error("service account insert returned no row.");
      return { account: mapServiceAccount(row), token };
    },

    async setServiceAccountEnabled(
      id: string,
      enabled: boolean,
    ): Promise<boolean> {
      const updated = await database
        .update(serviceAccounts)
        .set({ enabled, updatedAt: new Date() })
        .where(eq(serviceAccounts.id, id))
        .returning({ id: serviceAccounts.id });
      return updated.length > 0;
    },

    async deleteServiceAccount(id: string): Promise<boolean> {
      const removed = await database
        .delete(serviceAccounts)
        .where(eq(serviceAccounts.id, id))
        .returning({ id: serviceAccounts.id });
      return removed.length > 0;
    },

    /** Resolve a presented bearer token to an enabled account, and record its last use. */
    async serviceAccountForToken(
      token: string,
    ): Promise<ServiceAccount | null> {
      if (!token) return null;
      const hash = hashCallbackToken(token);
      const [row] = await database
        .select()
        .from(serviceAccounts)
        .where(eq(serviceAccounts.tokenHash, hash))
        .limit(1);
      if (!row?.enabled) return null;
      await database
        .update(serviceAccounts)
        .set({ lastUsedAt: new Date() })
        .where(eq(serviceAccounts.id, row.id))
        .catch(() => undefined);
      return mapServiceAccount(row);
    },

    /* ------------------------------- org policy ------------------------------- */

    async orgPolicy(): Promise<{
      publicShareRestricted: boolean;
      enterpriseTeamFeatures: boolean;
    }> {
      const rows = await database.select().from(orgPolicies);
      const byKey = new Map(rows.map((row) => [row.key, row.value]));
      const read = (key: OrgPolicyKey) => {
        const value = byKey.get(POLICY_KEYS[key]);
        return value === undefined
          ? ORG_POLICY_DEFAULTS[key]
          : value === "true";
      };
      return {
        publicShareRestricted: read("publicShareRestricted"),
        enterpriseTeamFeatures: read("enterpriseTeamFeatures"),
      };
    },

    async setOrgPolicy(
      key: OrgPolicyKey,
      value: boolean,
      by: string,
    ): Promise<void> {
      await database
        .insert(orgPolicies)
        .values({
          key: POLICY_KEYS[key],
          value: value ? "true" : "false",
          updatedBy: by,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: orgPolicies.key,
          set: {
            value: value ? "true" : "false",
            updatedBy: by,
            updatedAt: new Date(),
          },
        });
    },
  };
}

export type EnterpriseSettingsStore = ReturnType<
  typeof createEnterpriseSettingsStore
>;

function mapTrial(row: typeof trialGrants.$inferSelect): TrialGrant {
  return {
    id: row.id,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    seats: Number(row.seats),
    spendLimitMicros:
      row.spendLimitMicros === null ? null : Number(row.spendLimitMicros),
    expiresAt: row.expiresAt.toISOString(),
    grantedBy: row.grantedBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function mapServiceAccount(
  row: typeof serviceAccounts.$inferSelect,
): ServiceAccount {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    ownerUserId: row.ownerUserId,
    tokenPrefix: row.tokenPrefix,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    enabled: row.enabled,
    createdBy: row.createdBy,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Pure cap decision, shared by the routes, the usage bar and any caller enforcing a ceiling. */
export function spendVerdict(
  spentMicros: number,
  capMicros: number | null,
): {
  capped: boolean;
  exceeded: boolean;
  remainingMicros: number | null;
  usedPercent: number | null;
} {
  if (capMicros === null) {
    return {
      capped: false,
      exceeded: false,
      remainingMicros: null,
      usedPercent: null,
    };
  }
  const cap = Math.max(0, capMicros);
  const remaining = Math.max(0, cap - spentMicros);
  return {
    capped: true,
    exceeded: spentMicros >= cap,
    remainingMicros: remaining,
    usedPercent:
      cap === 0 ? 100 : Math.min(100, Math.round((spentMicros / cap) * 100)),
  };
}
