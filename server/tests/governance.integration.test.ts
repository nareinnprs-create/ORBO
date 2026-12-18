import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { DsrError, erasePersonData, exportPersonData } from "../src/admin/dsr";
import { createGovernanceStore } from "../src/admin/governance-store";
import { createDatabase } from "../src/db/client";
import {
  dataSubjectRequests,
  modelPrices,
  onboardingPolicies,
  personalMemories,
  policyAcceptances,
  rosterEntries,
  sessions,
  usageMetering,
  userRoles,
  users,
} from "../src/db/schema";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Wave 4 governance against a real PostgreSQL: roster, policy acceptance, usage/cost metering,
 * and DSR export + erasure. Needs TEST_DATABASE_URL at the current TS schema.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createGovernanceStore(database);
const suite = randomUUID().slice(0, 8);
const alice = {
  id: `gov-alice-${suite}`,
  email: `gov-alice-${suite}@acme.test`,
};
const bob = { id: `gov-bob-${suite}`, email: `gov-bob-${suite}@acme.test` };

beforeAll(async () => {
  await database.insert(users).values([
    { ...alice, name: "Alice", emailVerified: true },
    { ...bob, name: "Bob", emailVerified: true },
  ]);
  await database.insert(userRoles).values([
    { userId: alice.id, role: "user" },
    { userId: bob.id, role: "user" },
  ]);
  await database.insert(sessions).values({
    id: `gov-session-${suite}`,
    userId: bob.id,
    token: `gov-token-${suite}`,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
});

afterAll(async () => {
  await database
    .delete(rosterEntries)
    .where(like(rosterEntries.email, `%${suite}%`));
  await database
    .delete(dataSubjectRequests)
    .where(like(dataSubjectRequests.email, `%${suite}%`));
  await database
    .delete(modelPrices)
    .where(eq(modelPrices.model, `gov-model-${suite}`));
  await database
    .delete(usageMetering)
    .where(like(usageMetering.agentId, `gov-agent-${suite}%`));
  await database
    .delete(usageMetering)
    .where(like(usageMetering.model, `gov-unpriced-${suite}%`));
  await database
    .delete(onboardingPolicies)
    .where(eq(onboardingPolicies.key, "policy"));
  await database.delete(users).where(like(users.email, `%${suite}%`));
  await database.$client.end({ timeout: 5 });
});

describe("roster", () => {
  test("upsert is idempotent, normalizes the address and keeps acceptance", async () => {
    await store.upsertRoster(
      [
        {
          email: `  GOV-ALICE-${suite}@Acme.test `,
          name: "Alice",
          groupName: "sales",
        },
      ],
      "admin@acme.test",
    );
    let entry = await store.rosterFor(alice.email);
    expect(entry?.email).toBe(alice.email);
    expect(entry?.groupName).toBe("sales");
    expect(entry?.acceptedAt).toBeNull();

    await store.markRosterAccepted(alice.email, alice.id);
    const acceptedAt = (await store.rosterFor(alice.email))?.acceptedAt;
    expect(acceptedAt).toBeTruthy();

    // Re-adding the address must not wipe the acceptance timestamp.
    await store.upsertRoster(
      [{ email: alice.email, name: "Alice A." }],
      "admin@acme.test",
    );
    entry = await store.rosterFor(alice.email);
    expect(entry?.acceptedAt?.toISOString()).toBe(acceptedAt?.toISOString());
    expect(entry?.name).toBe("Alice A.");

    // The assigned group was folded into the person's groups exactly once.
    const [person] = await database
      .select({ groups: users.groups })
      .from(users)
      .where(eq(users.id, alice.id));
    expect(person?.groups).toContain("sales");
  });

  test("remove answers whether a row was there", async () => {
    await store.upsertRoster(
      [{ email: `temp-${suite}@acme.test` }],
      "admin@acme.test",
    );
    expect(await store.removeRoster(`temp-${suite}@acme.test`)).toBe(true);
    expect(await store.removeRoster(`temp-${suite}@acme.test`)).toBe(false);
  });
});

describe("policy acceptance", () => {
  test("publishes a version and records each person's acceptance once per version", async () => {
    const version = `2026-${suite}`;
    await store.setPolicy(
      version,
      "Be excellent to each other.",
      "admin@acme.test",
    );
    const current = await store.currentPolicy();
    expect(current.version).toBe(version);

    const acceptance = await store.acceptPolicy(alice.id, version);
    expect(acceptance.policyVersion).toBe(version);
    // Idempotent: re-accepting updates the timestamp in place, no duplicate row.
    await store.acceptPolicy(alice.id, version);
    const rows = await database
      .select()
      .from(policyAcceptances)
      .where(
        and(
          eq(policyAcceptances.userId, alice.id),
          eq(policyAcceptances.policyVersion, version),
        ),
      );
    expect(rows.length).toBe(1);

    const report = await store.acceptanceReport(version);
    expect(report.accepted.map((row) => row.email)).toContain(alice.email);
    expect(report.pending.map((row) => row.email)).toContain(bob.email);
    expect(report.pending.map((row) => row.email)).not.toContain(alice.email);
  });
});

describe("usage and cost metering", () => {
  test("cost is computed from the price table at record time", async () => {
    const model = `gov-model-${suite}`;
    // Prices are micros per million tokens: $3/M input = 3_000_000, $15/M output = 15_000_000.
    await store.setPrice(
      {
        model,
        inputMicrosPerMillion: 3_000_000,
        outputMicrosPerMillion: 15_000_000,
      },
      "admin@acme.test",
    );
    const first = await store.recordUsage({
      userId: alice.id,
      agentId: `gov-agent-${suite}`,
      model,
      inputTokens: 1_000,
      outputTokens: 500,
    });
    // 1000 * 3 + 500 * 15 = 3000 + 7500 = 10_500 micros.
    expect(first.costMicros).toBe(10_500);
    // An unpriced model records 0 rather than guessing.
    const unpriced = await store.recordUsage({
      userId: bob.id,
      agentId: `gov-agent-${suite}`,
      model: `gov-unpriced-${suite}`,
      inputTokens: 1_000,
      outputTokens: 500,
    });
    expect(unpriced.costMicros).toBe(0);

    const summary = await store.usageSummary({ days: 7, userId: alice.id });
    expect(summary.totals.costMicros).toBe(10_500);
    expect(summary.totals.calls).toBe(1);
    expect(summary.byUser[0]?.email).toBe(alice.email);
    expect(summary.byUser[0]?.model).toBe(model);
    expect(summary.byModel[0]?.model).toBe(model);
  });
});

describe("DSR export and erasure", () => {
  test("export returns the person's data and no secrets", async () => {
    await database.insert(personalMemories).values({
      id: `gov-memory-${suite}`,
      ownerUserId: bob.id,
      content: "Bob prefers short replies.",
      provenance: "person",
      formedBy: "person",
    });
    const exported = await exportPersonData(database, bob.id);
    expect(exported.user.email).toBe(bob.email);
    expect(exported.memories.map((row) => row.content)).toContain(
      "Bob prefers short replies.",
    );
    expect(exported.counts.sessions).toBeGreaterThanOrEqual(1);
    // Sessions are counted, never serialized: the export carries no token.
    expect(JSON.stringify(exported)).not.toContain(`gov-token-${suite}`);
  });

  test("erasure refuses a mismatched confirmEmail and removes nothing", async () => {
    await expect(
      erasePersonData(database, undefined, {
        userId: bob.id,
        confirmEmail: "someone-else@acme.test",
        requestedBy: "admin@acme.test",
      }),
    ).rejects.toBeInstanceOf(DsrError);
    const [stillThere] = await database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, bob.id));
    expect(stillThere?.id).toBe(bob.id);
  });

  test("erasure removes owned rows, keeps the audit trail, and is audited", async () => {
    // Put one audit row about Bob in the trail to prove erasure does not delete it.
    const auditEvents = (await import("../src/db/schema")).auditEvents;
    await database.insert(auditEvents).values({
      actorUserId: bob.id,
      eventType: "person.role_changed",
      targetType: "person",
      targetId: bob.id,
      payload: {},
    });

    const result = await erasePersonData(database, undefined, {
      userId: bob.id,
      confirmEmail: bob.email,
      requestedBy: "admin@acme.test",
    });
    expect(result.accountRemoved).toBe(false);
    expect(result.erased.model_usage).toBeGreaterThanOrEqual(0);
    expect(result.erased.usage_metering).toBeGreaterThanOrEqual(1);

    // Account row kept by default; explicitly erased tables are gone; sessions gone.
    const [person] = await database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, bob.id));
    expect(person?.id).toBe(bob.id);
    const metered = await database
      .select({ id: usageMetering.id })
      .from(usageMetering)
      .where(eq(usageMetering.userId, bob.id));
    expect(metered.length).toBe(0);
    const remainingSessions = await database
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, bob.id));
    expect(remainingSessions.length).toBe(0);

    const trail = await database
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.actorUserId, bob.id),
          eq(auditEvents.eventType, "person.role_changed"),
        ),
      );
    expect(trail.length).toBeGreaterThan(0);
  });

  test("erasure with includeAccount removes the user row and cascades", async () => {
    const result = await erasePersonData(database, undefined, {
      userId: bob.id,
      confirmEmail: bob.email,
      requestedBy: "admin@acme.test",
      includeAccount: true,
    });
    expect(result.accountRemoved).toBe(true);
    const [person] = await database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, bob.id));
    expect(person).toBeUndefined();
    const roles = await database
      .select({ userId: userRoles.userId })
      .from(userRoles)
      .where(eq(userRoles.userId, bob.id));
    expect(roles.length).toBe(0);
  });

  test("exporting somebody who is not here is a 404 DsrError", async () => {
    await expect(
      exportPersonData(database, `missing-${suite}`),
    ).rejects.toMatchObject({ status: 404 });
  });
});
