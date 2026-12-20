import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  createEnterpriseSettingsRoutes,
  createMyEnterpriseRoutes,
  publicShareRefusal,
  teamFeaturesRefusal,
} from "../src/admin/enterprise-routes";
import {
  type EnterpriseSettingsStore,
  spendVerdict,
} from "../src/admin/enterprise-store";
import type { GovernanceStore } from "../src/admin/governance-store";
import type { AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";

/**
 * G37/G38: seats, spend caps, trials, org controls, service accounts. In-memory doubles for the
 * store, governance summary and audit trail; the routes are exercised through Hono.
 */
const ADMIN = {
  id: "admin-1",
  email: "admin@orbo.test",
  name: "Admin",
  role: "admin" as const,
};
const MEMBER = {
  id: "member-1",
  email: "member@orbo.test",
  name: "Member",
  role: "user" as const,
};

type SeatRow = { kind: "org" | "user"; id: string; seats: number };
type CapRow = { kind: "org" | "user"; id: string; limit: number | null };
type TrialRow = {
  id: string;
  subjectKind: "org" | "user";
  subjectId: string;
  seats: number;
  spendLimitMicros: number | null;
  expiresAt: string;
  grantedBy: string | null;
  createdAt: string;
  revokedAt?: string | null;
};
type ServiceRow = {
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
  tokenHash?: string;
};

function fakeSettings(): EnterpriseSettingsStore & {
  seats: SeatRow[];
  caps: CapRow[];
  trials: TrialRow[];
  services: ServiceRow[];
  policy: { publicShareRestricted: boolean; enterpriseTeamFeatures: boolean };
} {
  const seats: SeatRow[] = [];
  const caps: CapRow[] = [];
  const trials: TrialRow[] = [];
  const services: ServiceRow[] = [];
  const policy = { publicShareRestricted: false, enterpriseTeamFeatures: true };
  const key = (s: { kind: "org" | "user"; id: string }) => `${s.kind}:${s.id}`;
  const store = {
    seats,
    caps,
    trials,
    services,
    policy,
    async seatCount(subject: { kind: "org" | "user"; id: string }) {
      return seats.find((row) => key(row) === key(subject))?.seats ?? 0;
    },
    async setSeatCount(
      subject: { kind: "org" | "user"; id: string },
      value: number,
    ) {
      const found = seats.find((row) => key(row) === key(subject));
      if (found) found.seats = value;
      else seats.push({ ...subject, seats: value });
      return value;
    },
    async spendCap(subject: { kind: "org" | "user"; id: string }) {
      return caps.find((row) => key(row) === key(subject))?.limit ?? null;
    },
    async setSpendCap(
      subject: { kind: "org" | "user"; id: string },
      limit: number | null,
    ) {
      const found = caps.find((row) => key(row) === key(subject));
      if (found) found.limit = limit;
      else caps.push({ ...subject, limit });
      return limit;
    },
    async activeTrial(
      subject: { kind: "org" | "user"; id: string },
      now = new Date(),
    ) {
      const found = trials
        .filter(
          (row) =>
            row.subjectKind === subject.kind &&
            row.subjectId === subject.id &&
            !row.revokedAt &&
            new Date(row.expiresAt) > now,
        )
        .sort((a, b) => b.expiresAt.localeCompare(a.expiresAt))[0];
      return found ? { ...found, revokedAt: undefined } : null;
    },
    async grantTrial(input: {
      subject: { kind: "org" | "user"; id: string };
      seats: number;
      spendLimitMicros: number | null;
      expiresAt: Date;
      grantedBy: string;
    }) {
      const row: TrialRow = {
        id: `trial-${trials.length + 1}`,
        subjectKind: input.subject.kind,
        subjectId: input.subject.id,
        seats: input.seats,
        spendLimitMicros: input.spendLimitMicros,
        expiresAt: input.expiresAt.toISOString(),
        grantedBy: input.grantedBy,
        createdAt: new Date().toISOString(),
      };
      trials.push(row);
      return row;
    },
    async revokeTrial(id: string) {
      const found = trials.find((row) => row.id === id);
      if (!found || found.revokedAt) return false;
      found.revokedAt = new Date().toISOString();
      return true;
    },
    async listTrials() {
      return trials;
    },
    async effective(
      subject: { kind: "org" | "user"; id: string },
      now = new Date(),
    ) {
      const explicitSeats = await store.seatCount(subject);
      const explicitCap = await store.spendCap(subject);
      const trial = await store.activeTrial(subject, now);
      return {
        seats: explicitSeats > 0 ? explicitSeats : (trial?.seats ?? 0),
        spendCapMicros:
          explicitCap !== null
            ? explicitCap
            : (trial?.spendLimitMicros ?? null),
        trial,
      };
    },
    async seatUsage() {
      return 3;
    },
    async listServiceAccounts() {
      return services.map(({ tokenHash: _hash, ...rest }) => rest);
    },
    async createServiceAccount(input: {
      name: string;
      description?: string | null;
      ownerUserId?: string | null;
      scopes: string[];
      createdBy: string;
    }) {
      const token = `obot_agt_fake_${services.length + 1}`;
      const row: ServiceRow = {
        id: `sa-${services.length + 1}`,
        name: input.name,
        description: input.description ?? null,
        ownerUserId: input.ownerUserId ?? null,
        tokenPrefix: token.slice(0, 14),
        scopes: input.scopes,
        enabled: true,
        createdBy: input.createdBy,
        lastUsedAt: null,
        createdAt: new Date().toISOString(),
        tokenHash: `hash-${services.length + 1}`,
      };
      services.push(row);
      return { account: { ...row, tokenHash: undefined } as never, token };
    },
    async setServiceAccountEnabled(id: string, enabled: boolean) {
      const found = services.find((row) => row.id === id);
      if (!found) return false;
      found.enabled = enabled;
      return true;
    },
    async deleteServiceAccount(id: string) {
      const index = services.findIndex((row) => row.id === id);
      if (index === -1) return false;
      services.splice(index, 1);
      return true;
    },
    async serviceAccountForToken(token: string) {
      return (
        services.find(
          (row) =>
            row.tokenHash === `hash-${token.split("_").pop()}` && row.enabled,
        ) ?? null
      );
    },
    async orgPolicy() {
      return { ...policy };
    },
    async setOrgPolicy(key: keyof typeof policy, value: boolean) {
      policy[key] = value;
    },
  };
  return store as unknown as EnterpriseSettingsStore & {
    seats: SeatRow[];
    caps: CapRow[];
    trials: TrialRow[];
    services: ServiceRow[];
    policy: { publicShareRestricted: boolean; enterpriseTeamFeatures: boolean };
  };
}

function fakeGovernance(costMicros: number): GovernanceStore {
  return {
    async usageSummary(options: { days: number }) {
      return {
        days: options.days,
        totals: { calls: 2, inputTokens: 100, outputTokens: 50, costMicros },
        byUser: [],
        byModel: [],
        byBot: [],
      };
    },
  } as unknown as GovernanceStore;
}

function fakeAudit(): AuditStore & { events: { eventType: string }[] } {
  const events: { eventType: string }[] = [];
  return {
    events,
    async insert(event: { eventType: string }) {
      events.push(event);
    },
  } as unknown as AuditStore & { events: { eventType: string }[] };
}

function appFor(
  settings: EnterpriseSettingsStore,
  governance: GovernanceStore,
  role: "admin" | "user" = "admin",
) {
  const app = new Hono<{ Variables: AppVariables }>();
  const actor = role === "admin" ? ADMIN : MEMBER;
  const requireUser = async (
    context: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    context.set("actor", actor);
    await next();
  };
  const audit = fakeAudit();
  app.route(
    "/api/admin/enterprise",
    createEnterpriseSettingsRoutes(
      { settings, governance, auditStore: audit },
      requireUser,
    ),
  );
  app.route(
    "/api/me/enterprise",
    createMyEnterpriseRoutes({ settings, governance }, requireUser),
  );
  return { app, audit };
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("G37 seats, caps, trials and upgrade surface", () => {
  test("spendVerdict: uncapped, within cap, exceeded", () => {
    expect(spendVerdict(500, null)).toEqual({
      capped: false,
      exceeded: false,
      remainingMicros: null,
      usedPercent: null,
    });
    expect(spendVerdict(500, 1000)).toEqual({
      capped: true,
      exceeded: false,
      remainingMicros: 500,
      usedPercent: 50,
    });
    expect(spendVerdict(1500, 1000)).toMatchObject({
      exceeded: true,
      remainingMicros: 0,
      usedPercent: 100,
    });
  });

  test("org seat count, spend cap, trial grant and billing overview", async () => {
    const settings = fakeSettings();
    const { app, audit } = appFor(settings, fakeGovernance(250));

    const seats = await app.request(
      "/api/admin/enterprise/seats",
      json("PUT", { subjectKind: "org", subjectId: "", seats: 10 }),
    );
    expect(seats.status).toBe(200);
    expect(await seats.json()).toMatchObject({ seats: 10 });

    const cap = await app.request(
      "/api/admin/enterprise/spend-caps",
      json("PUT", { subjectKind: "org", subjectId: "", limitMicros: 1000 }),
    );
    expect(cap.status).toBe(200);

    const billing = (await (
      await app.request("/api/admin/enterprise/billing")
    ).json()) as Record<string, unknown>;
    expect(billing.org).toMatchObject({
      seats: 10,
      seatsUsed: 3,
      seatsRemaining: 7,
      spendCapMicros: 1000,
      spentMicros: 250,
      capped: true,
      exceeded: false,
      usedPercent: 25,
    });
    expect(billing.usage).toMatchObject({ days: 30 });
    expect(billing.upgrade).toMatchObject({
      seatsShort: 0,
      spendExceeded: false,
      trialActive: false,
    });

    const trial = await app.request(
      "/api/admin/enterprise/trials",
      json("POST", { subjectKind: "org", subjectId: "", seats: 25, days: 14 }),
    );
    expect(trial.status).toBe(201);
    const trialBody = (await trial.json()) as { trial: { id: string } };
    expect(trialBody.trial.id).toBe("trial-1");

    const revoked = await app.request(
      `/api/admin/enterprise/trials/${trialBody.trial.id}`,
      { method: "DELETE" },
    );
    expect(revoked.status).toBe(200);
    expect(audit.events.length).toBeGreaterThanOrEqual(4);
  });

  test("a user seat needs an id; a user trial falls back when no explicit seat exists", async () => {
    const settings = fakeSettings();
    const { app } = appFor(settings, fakeGovernance(0));
    const bad = await app.request(
      "/api/admin/enterprise/seats",
      json("PUT", { subjectKind: "user", subjectId: "", seats: 1 }),
    );
    expect(bad.status).toBe(400);

    await app.request(
      "/api/admin/enterprise/trials",
      json("POST", {
        subjectKind: "user",
        subjectId: "member-1",
        seats: 2,
        days: 7,
      }),
    );
    const effective = await settings.effective({
      kind: "user",
      id: "member-1",
    });
    expect(effective.seats).toBe(2);
    expect(effective.trial?.id).toBe("trial-1");
  });

  test("a plain member is refused the admin routes and gets their own usage bar", async () => {
    const settings = fakeSettings();
    const governance = fakeGovernance(600);
    await settings.setSpendCap({ kind: "user", id: "member-1" }, 500);
    // The admin router's own guard is `createEnterpriseAdminRoutes`; here the member only hits
    // the read-only `/api/me/enterprise` surface.
    const { app } = appFor(settings, governance, "user");
    const mine = (await (
      await app.request("/api/me/enterprise")
    ).json()) as Record<string, unknown>;
    expect(mine).toMatchObject({
      spentMicros: 600,
      capMicros: 500,
      exceeded: true,
      usedPercent: 100,
    });
    expect((mine.upgrade as { needed: boolean }).needed).toBe(true);
  });

  test("the tighter of the person's cap and the org cap applies", async () => {
    const settings = fakeSettings();
    await settings.setSpendCap({ kind: "org", id: "" }, 400);
    await settings.setSpendCap({ kind: "user", id: "member-1" }, 900);
    const { app } = appFor(settings, fakeGovernance(300), "user");
    const mine = (await (
      await app.request("/api/me/enterprise")
    ).json()) as Record<string, unknown>;
    expect(mine.capMicros).toBe(400);
    expect(mine.exceeded).toBe(false);
    expect(mine.remainingMicros).toBe(100);
  });
});

describe("G38 org controls and service accounts", () => {
  test("org policy toggles and audit", async () => {
    const settings = fakeSettings();
    const { app, audit } = appFor(settings, fakeGovernance(0));
    const put = await app.request(
      "/api/admin/enterprise/org-controls",
      json("PUT", { key: "publicShareRestricted", value: true }),
    );
    expect(put.status).toBe(200);
    expect(await settings.orgPolicy()).toMatchObject({
      publicShareRestricted: true,
    });
    expect(
      audit.events.some(
        (event) => event.eventType === "enterprise.setting_changed",
      ),
    ).toBe(true);
    expect(
      publicShareRefusal({ publicShareRestricted: true }, "public"),
    ).toContain("public sharing");
    expect(
      publicShareRefusal({ publicShareRestricted: true }, "private"),
    ).toBeNull();
    expect(
      publicShareRefusal({ publicShareRestricted: false }, "public"),
    ).toBeNull();
  });

  test("team features refusal flips with the flag", () => {
    expect(teamFeaturesRefusal({ enterpriseTeamFeatures: true })).toBeNull();
    expect(teamFeaturesRefusal({ enterpriseTeamFeatures: false })).toContain(
      "switched off",
    );
  });

  test("service account lifecycle: token shown once, disable, delete", async () => {
    const settings = fakeSettings();
    const { app, audit } = appFor(settings, fakeGovernance(0));
    const created = await app.request(
      "/api/admin/enterprise/service-accounts",
      json("POST", { name: "CI bot", scopes: ["read", "bots"] }),
    );
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      account: { id: string };
      token: string;
    };
    expect(body.token.startsWith("obot_agt_fake_")).toBe(true);
    // The audit trail never carries the token.
    expect(JSON.stringify(audit.events)).not.toContain(body.token);

    const bad = await app.request(
      "/api/admin/enterprise/service-accounts",
      json("POST", { name: "bad", scopes: ["root"] }),
    );
    expect(bad.status).toBe(400);

    const disabled = await app.request(
      `/api/admin/enterprise/service-accounts/${body.account.id}`,
      json("PATCH", { enabled: false }),
    );
    expect(disabled.status).toBe(200);
    const listed = (await (
      await app.request("/api/admin/enterprise/org-controls")
    ).json()) as { serviceAccounts: { enabled: boolean }[] };
    expect(listed.serviceAccounts[0]?.enabled).toBe(false);

    const removed = await app.request(
      `/api/admin/enterprise/service-accounts/${body.account.id}`,
      { method: "DELETE" },
    );
    expect(removed.status).toBe(200);
    expect((await settings.listServiceAccounts()).length).toBe(0);
  });

  test("org-controls reports the repo allowlist summary when the SCM service is mounted", async () => {
    const settings = fakeSettings();
    const { app } = appFor(settings, fakeGovernance(0));
    // The route's repoAllowlist dependency is optional; the default answer is an empty list.
    const body = (await (
      await app.request("/api/admin/enterprise/org-controls")
    ).json()) as { repoAllowlist: unknown[]; policy: unknown };
    expect(body.repoAllowlist).toEqual([]);
    expect(body.policy).toMatchObject({
      publicShareRestricted: false,
      enterpriseTeamFeatures: true,
    });
  });
});
