/**
 * Data-subject export and erasure for one person.
 *
 * EXPORT gathers what the deployment holds about one user id, projected so no secret leaves: the
 * profile row, roles, sessions (count only, never the token), preferences, standing instructions,
 * personal memories, routines, channels, agents, approval rules, saved login *metadata* (never the
 * encrypted secret), model usage, metered tokens and the audit rows they acted in. Only tables
 * keyed on a user id are read; shared org records stay out.
 *
 * ERASURE is intentionally narrow: it deletes the rows a DSR can honestly call "their data" and
 * leaves the audit trail alone (append-only, retention owns it) and leaves the user row itself
 * unless the caller asks for `includeAccount`. Before anything is removed the person's sessions
 * end and their address is deny-listed, so a live cookie cannot recreate data mid-erasure. Rows
 * with a real `on delete cascade` from `users` are removed by the database when the account row
 * goes; the tables with no FK to `users` (composio/brokered connections, model_usage,
 * usage_metering, learning_thread_bindings, scim_projection_grants) are removed explicitly
 * whether or not the account row goes.
 *
 * Neither method is reachable by the person themselves: the routes that call them are
 * administrator-only. A self-service export would be a separate, narrower projection.
 *
 * RETENTION after `includeAccount: true` (the whole-account path):
 * - Kept on purpose: `audit_events` rows already written, and the `revoked_access` row that
 *   deny-lists the address so a later sign-in cannot silently recreate the account. The audit
 *   trail's own retention owns those rows; erasure does not shorten it.
 * - Removed: owned rows listed above, the `users` row, and everything with `on delete cascade`
 *   from it (sessions, accounts, user roles, memberships, SCIM identity rows, ...).
 * - The erasure itself is recorded on the audit trail and in governance DSR history by the route.
 * - Without `includeAccount` the account row stays and keeps its profile and sign-in links.
 */
import { and, asc, desc, eq } from "drizzle-orm";
import { type AuditStore, recordAuditEvent } from "../audit";
import type { Database } from "../db/client";
import {
  accounts,
  agentProfiles,
  approvalPreferences,
  approvalRequests,
  approvalRules,
  auditEvents,
  brokeredConnections,
  channelMemberships,
  channels,
  composioConnections,
  learningThreadBindings,
  modelUsage,
  personalMemories,
  revokedAccess,
  routines,
  savedLogins,
  scimProjectionGrants,
  sessions,
  threads,
  usageMetering,
  userInstructions,
  userRoles,
  users,
} from "../db/schema";

export type DsrExport = {
  exportedAt: string;
  user: {
    id: string;
    email: string;
    name: string | null;
    image: string | null;
    createdAt: string;
    lastSignedInAt: string | null;
    onboardingCompletedAt: string | null;
    preferences: unknown;
    groups: string[];
  };
  roles: string[];
  instructions: string | null;
  memories: {
    id: string;
    content: string;
    provenance: string;
    reviewState: string;
    createdAt: string;
  }[];
  routines: {
    id: string;
    agentId: string;
    instruction: string;
    cron: string;
    timezone: string;
    enabled: boolean;
  }[];
  channels: { id: string; name: string }[];
  agents: { agentId: string; title: string; roleDescription: string }[];
  approvals: {
    preferences: unknown;
    requests: unknown[];
    rules: unknown[];
  }[];
  savedLogins: {
    id: string;
    origin: string;
    username: string;
    createdAt: string;
  }[];
  modelUsage: {
    model: string;
    source: string;
    allowed: boolean;
    createdAt: string;
  }[];
  usage: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    costMicros: number;
    createdAt: string;
  }[];
  audit: {
    eventType: string;
    targetType: string;
    targetId: string | null;
    createdAt: string;
  }[];
  counts: Record<string, number>;
};

export class DsrError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "DsrError";
  }
}

function iso(value: Date | null | undefined) {
  return value ? value.toISOString() : null;
}

export async function exportPersonData(
  database: Database,
  userId: string,
): Promise<DsrExport> {
  const [person] = await database
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!person) throw new DsrError("That person is not here.", 404);

  const [roleRows, instructionRows, memoryRows, routineRows, channelRows] =
    await Promise.all([
      database
        .select({ role: userRoles.role })
        .from(userRoles)
        .where(eq(userRoles.userId, userId)),
      database
        .select({ instructions: userInstructions.instructions })
        .from(userInstructions)
        .where(eq(userInstructions.userId, userId))
        .limit(1),
      database
        .select({
          id: personalMemories.id,
          content: personalMemories.content,
          provenance: personalMemories.provenance,
          reviewState: personalMemories.reviewState,
          createdAt: personalMemories.createdAt,
        })
        .from(personalMemories)
        .where(eq(personalMemories.ownerUserId, userId))
        .orderBy(asc(personalMemories.createdAt)),
      database
        .select({
          id: routines.id,
          agentId: routines.agentId,
          instruction: routines.instruction,
          cron: routines.cron,
          timezone: routines.timezone,
          enabled: routines.enabled,
        })
        .from(routines)
        .where(eq(routines.ownerUserId, userId)),
      database
        .select({ id: channels.id, name: channels.name })
        .from(channelMemberships)
        .innerJoin(channels, eq(channels.id, channelMemberships.channelId))
        .where(eq(channelMemberships.userId, userId)),
    ]);

  const [
    profileRows,
    approvalPrefRows,
    approvalRequestRows,
    approvalRuleRows,
    loginRows,
  ] = await Promise.all([
    database
      .select({
        agentId: agentProfiles.agentId,
        title: agentProfiles.title,
        roleDescription: agentProfiles.roleDescription,
      })
      .from(agentProfiles)
      .where(eq(agentProfiles.ownerUserId, userId)),
    database
      .select()
      .from(approvalPreferences)
      .where(eq(approvalPreferences.ownerUserId, userId))
      .limit(1),
    database
      .select({
        id: approvalRequests.id,
        action: approvalRequests.action,
        status: approvalRequests.status,
        createdAt: approvalRequests.createdAt,
      })
      .from(approvalRequests)
      .where(eq(approvalRequests.ownerUserId, userId)),
    database
      .select({
        id: approvalRules.id,
        botId: approvalRules.botId,
        toolRef: approvalRules.toolRef,
        behaviour: approvalRules.behaviour,
        createdAt: approvalRules.createdAt,
      })
      .from(approvalRules)
      .where(eq(approvalRules.ownerUserId, userId)),
    // Metadata only: the encrypted secret stays in the database and never enters an export.
    database
      .select({
        id: savedLogins.id,
        origin: savedLogins.origin,
        username: savedLogins.username,
        createdAt: savedLogins.createdAt,
      })
      .from(savedLogins)
      .where(eq(savedLogins.ownerUserId, userId)),
  ]);

  const [usageRows, modelRows, auditRows, sessionCount, accountCount] =
    await Promise.all([
      database
        .select({
          model: usageMetering.model,
          inputTokens: usageMetering.inputTokens,
          outputTokens: usageMetering.outputTokens,
          costMicros: usageMetering.costMicros,
          createdAt: usageMetering.createdAt,
        })
        .from(usageMetering)
        .where(eq(usageMetering.userId, userId))
        .orderBy(asc(usageMetering.createdAt)),
      database
        .select({
          model: modelUsage.model,
          source: modelUsage.source,
          allowed: modelUsage.allowed,
          createdAt: modelUsage.createdAt,
        })
        .from(modelUsage)
        .where(eq(modelUsage.userId, userId))
        .orderBy(asc(modelUsage.createdAt)),
      database
        .select({
          eventType: auditEvents.eventType,
          targetType: auditEvents.targetType,
          targetId: auditEvents.targetId,
          createdAt: auditEvents.createdAt,
        })
        .from(auditEvents)
        .where(eq(auditEvents.actorUserId, userId))
        .orderBy(desc(auditEvents.createdAt))
        .limit(1_000),
      database
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.userId, userId)),
      database
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.userId, userId)),
    ]);

  return {
    exportedAt: new Date().toISOString(),
    user: {
      id: person.id,
      email: person.email,
      name: person.name,
      image: person.image,
      createdAt: person.createdAt.toISOString(),
      lastSignedInAt: iso(person.lastSignedInAt),
      onboardingCompletedAt: iso(person.onboardingCompletedAt),
      preferences: person.preferences,
      groups: person.groups,
    },
    roles: roleRows.map((row) => row.role),
    instructions: instructionRows[0]?.instructions ?? null,
    memories: memoryRows.map((row) => ({
      id: row.id,
      content: row.content,
      provenance: row.provenance,
      reviewState: row.reviewState,
      createdAt: row.createdAt.toISOString(),
    })),
    routines: routineRows,
    channels: channelRows,
    agents: profileRows,
    approvals: [
      {
        preferences: approvalPrefRows[0] ?? null,
        requests: approvalRequestRows.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
        rules: approvalRuleRows.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
      },
    ],
    savedLogins: loginRows.map((row) => ({
      id: row.id,
      origin: row.origin,
      username: row.username,
      createdAt: row.createdAt.toISOString(),
    })),
    modelUsage: modelRows.map((row) => ({
      model: row.model,
      source: row.source,
      allowed: row.allowed,
      createdAt: row.createdAt.toISOString(),
    })),
    usage: usageRows.map((row) => ({
      model: row.model,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      costMicros: Number(row.costMicros),
      createdAt: row.createdAt.toISOString(),
    })),
    audit: auditRows.map((row) => ({
      eventType: row.eventType,
      targetType: row.targetType,
      targetId: row.targetId,
      createdAt: row.createdAt.toISOString(),
    })),
    counts: {
      sessions: sessionCount.length,
      accounts: accountCount.length,
      memories: memoryRows.length,
      routines: routineRows.length,
      channels: channelRows.length,
      agents: profileRows.length,
      approvals: approvalRequestRows.length,
      rules: approvalRuleRows.length,
      savedLogins: loginRows.length,
      usage: usageRows.length,
      modelUsage: modelRows.length,
      audit: auditRows.length,
    },
  };
}

export type ErasureResult = {
  userId: string;
  email: string;
  erased: Record<string, number>;
  accountRemoved: boolean;
};

/**
 * Remove one person's owned rows. The audit trail is never deleted. `confirmEmail` must match the
 * person's address, so a wrong user id cannot erase someone.
 */
export async function erasePersonData(
  database: Database,
  auditStore: AuditStore | undefined,
  input: {
    userId: string;
    confirmEmail: string;
    requestedBy: string;
    includeAccount?: boolean;
  },
): Promise<ErasureResult> {
  const [person] = await database
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!person) throw new DsrError("That person is not here.", 404);
  if (
    person.email.trim().toLowerCase() !==
    input.confirmEmail.trim().toLowerCase()
  ) {
    throw new DsrError(
      "confirmEmail must match the person's address before anything is erased.",
      409,
    );
  }

  const erased: Record<string, number> = {};
  const erasedRows = async (
    name: string,
    run: Promise<{ id: string }[]>,
  ): Promise<void> => {
    erased[name] = (await run).length;
  };

  await database.transaction(async (tx) => {
    // Stop them getting back in before deleting anything.
    await tx.delete(sessions).where(eq(sessions.userId, input.userId));
    await tx
      .insert(revokedAccess)
      .values({
        email: person.email.trim().toLowerCase(),
        revokedBy: input.requestedBy,
      })
      .onConflictDoNothing();

    // Tables with no FK to users: a hard delete of the account row would leave these behind.
    await erasedRows(
      "composio_connections",
      tx
        .delete(composioConnections)
        .where(eq(composioConnections.userId, input.userId))
        .returning({ id: composioConnections.toolkit }),
    );
    await erasedRows(
      "brokered_connections",
      tx
        .delete(brokeredConnections)
        .where(
          and(
            eq(brokeredConnections.userId, input.userId),
            eq(brokeredConnections.holder, "person"),
          ),
        )
        .returning({ id: brokeredConnections.app }),
    );
    await erasedRows(
      "model_usage",
      tx
        .delete(modelUsage)
        .where(eq(modelUsage.userId, input.userId))
        .returning({ id: modelUsage.id }),
    );
    await erasedRows(
      "usage_metering",
      tx
        .delete(usageMetering)
        .where(eq(usageMetering.userId, input.userId))
        .returning({ id: usageMetering.id }),
    );
    await erasedRows(
      "learning_thread_bindings",
      tx
        .delete(learningThreadBindings)
        .where(eq(learningThreadBindings.userId, input.userId))
        .returning({ id: learningThreadBindings.threadId }),
    );
    await erasedRows(
      "scim_projection_grants",
      tx
        .delete(scimProjectionGrants)
        .where(eq(scimProjectionGrants.userId, input.userId))
        .returning({ id: scimProjectionGrants.id }),
    );

    if (input.includeAccount) {
      const owned = await tx
        .select({ id: threads.threadId })
        .from(threads)
        .where(eq(threads.ownerUserId, input.userId));
      erased.threads = owned.length;
      // Everything with a real FK cascades from this row.
      await tx.delete(users).where(eq(users.id, input.userId));
      erased.users = 1;
    }
  });

  if (auditStore) {
    await recordAuditEvent(auditStore, {
      eventType: "person.dsr_erased",
      targetType: "person",
      targetId: input.userId,
      actorUserId: input.userId,
      payload: {
        email: person.email,
        erased,
        accountRemoved: input.includeAccount === true,
        by: input.requestedBy,
        note: "Audit trail kept: append-only, retention owns its deletion.",
      },
    }).catch(() => undefined);
  }

  return {
    userId: input.userId,
    email: person.email,
    erased,
    accountRemoved: input.includeAccount === true,
  };
}
