import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  type EnterpriseControls,
  installEnterpriseControls,
} from "../src/admin/controls";
import {
  type EnterpriseSettingsStore,
  type Subject,
  spendVerdict,
} from "../src/admin/enterprise-store";
import { createEnterpriseGate } from "../src/admin/gate";
import type { AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";

/**
 * G37: the spend-cap decision and the gate's enforcement. A stub database (no Postgres) backs
 * `installEnterpriseControls` so the real gate runs: a capped person's model run is refused with
 * a clear message and an audit row, and raising the cap lets the next run through.
 */
const MEMBER = {
  id: "member-1",
  email: "member@orbo.test",
  name: "Member",
  role: "user" as const,
};

type Cap = { user?: number | null; org?: number | null };
type State = { caps: Cap; spent: number };

/** A drizzle-shaped stub: every chain ends in an awaitable array or a single row. */
function stubDatabase(_state: State): never {
  const query = (rows: unknown[]) => {
    // A real Promise is awaitable; the drizzle chain methods are attached to it so a call like
    // `db.select().from(x).where(y)` resolves to the rows.
    const result = Promise.resolve(rows) as Promise<unknown[]> &
      Record<string, unknown>;
    for (const method of [
      "from",
      "where",
      "limit",
      "orderBy",
      "groupBy",
      "leftJoin",
      "values",
      "set",
      "returning",
      "onConflictDoUpdate",
    ]) {
      result[method] = () => result;
    }
    return result;
  };
  const database = {
    select: () => query([]),
    insert: () => query([]),
    update: () => query([]),
    delete: () => query([]),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(database),
  };
  return database as never;
}

function settingsStore(state: State): EnterpriseSettingsStore {
  return {
    async effective(subject: Subject) {
      const explicit =
        subject.kind === "user" ? state.caps.user : state.caps.org;
      return {
        seats: 0,
        spendCapMicros: explicit ?? null,
        trial: null,
      };
    },
  } as unknown as EnterpriseSettingsStore;
}

function auditFake(): AuditStore & {
  events: { eventType: string; payload?: Record<string, unknown> }[];
} {
  const events: { eventType: string; payload?: Record<string, unknown> }[] = [];
  return {
    events,
    async insert(event: {
      eventType: string;
      payload?: Record<string, unknown>;
    }) {
      events.push(event);
    },
  } as unknown as AuditStore & {
    events: { eventType: string; payload?: Record<string, unknown> }[];
  };
}

const state: State = { caps: {}, spent: 0 };
const audit = auditFake();
let controls: EnterpriseControls;

function appFor(actor: typeof MEMBER) {
  const app = new Hono<{ Variables: AppVariables }>();
  const requireUser = async (
    context: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    context.set("actor", actor);
    await next();
  };
  app.use("/api/*", createEnterpriseGate(requireUser));
  app.post("/api/copilotkit/agent/bot-1/run", (context) =>
    context.json({ ran: true }),
  );
  return app;
}

beforeAll(async () => {
  controls = await installEnterpriseControls({
    database: stubDatabase(state),
    databaseUrl: "postgres://stub:stub@127.0.0.1:1/stub",
    auditStore: audit,
    env: {},
    settings: settingsStore(state),
    usage: async () => ({ totals: { costMicros: state.spent } }),
  });
});

afterAll(async () => {
  await controls?.stop();
});

const run = (app: Hono<{ Variables: AppVariables }>) =>
  app.request("/api/copilotkit/agent/bot-1/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId: "t", runId: "r" }),
  });

describe("G37 spend caps", () => {
  test("spendVerdict: uncapped, under, at and over the cap", () => {
    expect(spendVerdict(5_000_000, null)).toEqual({
      capped: false,
      exceeded: false,
      remainingMicros: null,
      usedPercent: null,
    });
    expect(spendVerdict(2_500_000, 10_000_000)).toMatchObject({
      capped: true,
      exceeded: false,
      remainingMicros: 7_500_000,
      usedPercent: 25,
    });
    expect(spendVerdict(10_000_000, 10_000_000)).toMatchObject({
      capped: true,
      exceeded: true,
      remainingMicros: 0,
      usedPercent: 100,
    });
  });

  test("a capped person at the cap is refused with a message and an audit row", async () => {
    state.caps = { user: 1_000_000 };
    state.spent = 1_500_000;
    const app = appFor(MEMBER);
    const refused = await run(app);
    expect(refused.status).toBe(403);
    const body = (await refused.json()) as { error: string; reason?: string };
    expect(body.error).toContain("spend cap");
    expect(body.error).toContain("$1.50 of $1.00");
    expect(body.reason).toBe("spend_cap");
    const refusal = audit.events.find(
      (event) =>
        event.eventType === "model.refused" &&
        event.payload?.reason === "spend_cap",
    );
    expect(refusal).toBeDefined();
    expect(refusal?.payload?.capMicros).toBe(1_000_000);
    expect(refusal?.payload?.spentMicros).toBe(1_500_000);
  });

  test("under the cap the run proceeds; raising the cap lets the next run through", async () => {
    state.caps = { user: 1_000_000 };
    state.spent = 400_000;
    const app = appFor(MEMBER);
    expect((await run(app)).status).toBe(200);

    // Over the cap: refused.
    state.spent = 1_000_000;
    expect((await run(app)).status).toBe(403);

    // An administrator raises the cap: the next run is admitted without a restart.
    state.caps = { user: 5_000_000 };
    expect((await run(app)).status).toBe(200);
  });

  test("the organization cap applies when the person has none (tighter wins)", async () => {
    state.caps = { org: 2_000_000 };
    state.spent = 2_500_000;
    const app = appFor(MEMBER);
    const refused = await run(app);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toContain(
      "$2.50 of $2.00",
    );

    // The person's own, tighter cap applies over the organization's.
    state.caps = { user: 1_000_000, org: 2_000_000 };
    state.spent = 1_200_000;
    const tighter = await run(app);
    expect(tighter.status).toBe(403);
    expect(((await tighter.json()) as { error: string }).error).toContain(
      "$1.20 of $1.00",
    );
  });
});
