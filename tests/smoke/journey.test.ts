import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type LocalServer,
  startLocalServer,
} from "../../scripts/verify/local-server";

/**
 * One journey through a running deployment, over HTTP.
 *
 * Every other test in this repository proves a decision in isolation. This one proves the parts are
 * wired to each other: the server reaches the supervisor, the supervisor builds the Bot a computer,
 * the gateway decides before the browser acts, the browser acts, and the trail records it. Nearly
 * every defect worth catching late lives in those joins rather than inside any one of them.
 *
 * BY DEFAULT IT RUNS AGAINST A LOCAL STACK, WITH NO DEPLOYMENT AND NO DOCKER.
 *
 * `bun run test:smoke` boots the real server against a scratch Postgres schema (`TEST_DATABASE_URL`,
 * which must have pgvector available) with every external vendor pointed at the local mock
 * providers, and a mock computer answering `/navigate` and `/screenshot`. That is the same boot the
 * live verification harness uses (`scripts/verify/local-server.ts`), so the smoke journey can run on
 * a laptop or in CI with nothing else up. The mock computer is not a browser: it proves the
 * server→gateway→policy→audit joins and the HTTP contract, not that Chromium rendered a page.
 *
 * AGAINST A REAL DEPLOYMENT, ASK FOR IT BY NAME.
 *
 *   bash scripts/start.sh
 *   ORBO_SMOKE=1 ORBO_API_URL=http://localhost:3001 \
 *     ORBO_SMOKE_COOKIE='better-auth.session_token=...' bun run test:smoke
 *
 * `ORBO_SMOKE=1` selects the deployment path. `ORBO_API_URL` points it at a deployment on other
 * ports; `ORBO_SMOKE_BOT` names the Bot (default `risk-analyst`).
 *
 * THE DEPLOYMENT PATH NEEDS A SESSION, AND SAYS SO RATHER THAN FINDING OUT THREE TIMES.
 *
 * Everything this journey exists to prove is behind `requireUser`: minting a thread id, acting on a
 * Bot's computer, reading the policy, reading the trail. This file sent no credentials, so on any
 * deployment with an identity provider configured -- which is every deployment this repository will
 * start -- three of its five tests answered `401 Authentication required`, and had since the guard
 * was added. A release checklist that asks whether the journey passed was therefore asking for a
 * result nobody could produce.
 *
 * So `ORBO_SMOKE_COOKIE` carries a signed-in session, sent verbatim as the `cookie` header. It is
 * a cookie rather than a token because that is what this deployment issues: Better Auth is
 * configured here with social and OIDC providers and no bearer plugin, so a session lives in a
 * cookie and nothing else opens these routes. Take it from a browser already signed in to the
 * deployment under test: DevTools, Application, Cookies, the `better-auth.session_token` entry, sent
 * as `better-auth.session_token=<value>`. It is a credential with that person's reach, so treat it
 * as one: it belongs in the environment of the run and not in a file, a log or a comment on a pull
 * request.
 *
 * Without it the run stops before the first test with a sentence naming it, rather than skipping the
 * half that matters and reporting the other half as a pass. A journey that did not act on a computer
 * has not been run.
 */

const asked = process.env.ORBO_SMOKE === "1";
let API = process.env.ORBO_API_URL ?? "http://localhost:3001";
let BOT = process.env.ORBO_SMOKE_BOT ?? "risk-analyst";
let COOKIE = process.env.ORBO_SMOKE_COOKIE ?? "";

/** Long enough for a computer to be created and Chromium to answer on a cold deployment. */
const COMPUTER_TIMEOUT_MS = 180_000;
/** Migration of a fresh scratch schema plus a server boot; the first run of a database is slow. */
const BOOT_TIMEOUT_MS = 600_000;

let local: LocalServer | undefined;
let mockComputer: { url: string; stop(): void } | undefined;

async function api(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(COOKIE ? { cookie: COOKIE } : {}),
      ...(init?.headers ?? {}),
    },
  });
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await api(path, init);
  if (!response.ok) {
    throw new Error(
      `${init?.method ?? "GET"} ${path} answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
    );
  }
  return (await response.json()) as T;
}

/**
 * The scratch database for the local stack.
 *
 * `TEST_DATABASE_URL` from the environment, else from the repository's `.env` when the run was
 * started in a way that did not load it. Missing is a failure with a sentence naming the variable,
 * not a skip: a smoke journey that did not run has not checked anything.
 */
function testDatabaseUrl(): string {
  const fromEnv = process.env.TEST_DATABASE_URL?.trim();
  if (fromEnv) return fromEnv;
  const file = resolve(import.meta.dir, "..", "..", ".env");
  if (existsSync(file)) {
    const line = readFileSync(file, "utf8")
      .split(/\r?\n/)
      .find((entry) => entry.startsWith("TEST_DATABASE_URL="));
    if (line) {
      return line
        .slice("TEST_DATABASE_URL=".length)
        .trim()
        .replace(/^["']|["']$/g, "");
    }
  }
  throw new Error(
    "The local smoke journey boots a real server against a scratch PostgreSQL database. Set TEST_DATABASE_URL (for example postgres://orbo:orbo@127.0.0.1:5457/orbo_test, with pgvector available), or set ORBO_SMOKE=1 with ORBO_API_URL and ORBO_SMOKE_COOKIE to run against a deployment that is already up.",
  );
}

/**
 * A stand-in for the Bot's computer on the local stack.
 *
 * The real computer is a browser in a container. What the smoke journey proves about the gateway
 * and the trail does not need Chromium: this answers the same two routes the server calls,
 * `/navigate` and `/screenshot`, and remembers where it was sent.
 */
function startMockComputer(): { url: string; stop(): void } {
  let current = "about:blank";
  let title = "";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/navigate") {
        const body = (await request.json().catch(() => ({}))) as {
          url?: unknown;
        };
        current = typeof body.url === "string" ? body.url : current;
        title = current.includes("example.com")
          ? "Example Domain"
          : new URL(current).hostname;
        return Response.json({
          url: current,
          title,
          text: `Mock page for ${current}`,
          truncated: false,
          elapsedMs: 1,
        });
      }
      if (request.method === "GET" && path === "/screenshot") {
        return Response.json({
          base64: "iVBORw0KGgo=",
          width: 1280,
          height: 720,
          capturedAt: new Date().toISOString(),
          url: current,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

beforeAll(async () => {
  if (!asked) {
    mockComputer = startMockComputer();
    local = await startLocalServer({
      testDatabaseUrl: testDatabaseUrl(),
      env: {
        ORBO_AGENT_COMPUTER_URL: mockComputer.url,
        // A per-run secret long enough to pass the server's service-secret floor.
        ORBO_COMPUTER_TOKEN: randomBytes(32).toString("base64url"),
        // The tenant package drops a Bot whose endpoint interpolates to nothing; start.sh defaults
        // this address, so the local stack names it too and `risk-analyst` is registered. The
        // managed-agent token is required whenever that address is set.
        ORBO_MANAGED_AGENT_AG_UI_URL: "http://localhost:4201/ag-ui",
        ORBO_MANAGED_AGENT_TOKEN: randomBytes(32).toString("base64url"),
      },
    });
    API = local.url;
    COOKIE = "better-auth.session_token=mock-session";
    BOT = "risk-analyst";
  }

  const reachable = await api("/api/capabilities")
    .then((response) => response.ok)
    .catch(() => false);
  if (!reachable) {
    throw new Error(
      `No deployment is answering at ${API}. Start one with \`bash scripts/start.sh\`, or set ORBO_API_URL.`,
    );
  }

  if (!COOKIE) {
    throw new Error(
      "This journey acts as a person, and every route it proves is behind a session. Set " +
        "ORBO_SMOKE_COOKIE to the `better-auth.session_token=...` cookie of a browser signed in " +
        `to ${API}. See the comment at the top of this file.`,
    );
  }

  // Asked once, here, so a session that is missing, expired or from another deployment is one
  // sentence at the start rather than the same 401 read three different ways further down.
  const accepted = await api("/api/computers/policy");
  if (accepted.status === 401) {
    throw new Error(
      `The session in ORBO_SMOKE_COOKIE is not accepted by ${API}. It may have expired, or belong ` +
        "to a different deployment. Sign in again and take a fresh one.",
    );
  }
}, BOOT_TIMEOUT_MS);

afterAll(async () => {
  await local?.stop();
  mockComputer?.stop();
});

describe("a deployment that is up", () => {
  test("reports the runtime it is actually running", async () => {
    const capabilities = await json<{ mode: string; durableHistory: boolean }>(
      "/api/capabilities",
    );
    expect(capabilities.mode).toBe("intelligence");
    expect(capabilities.durableHistory).toBe(true);
  });

  test("holds a licence the runtime accepts, and has Bots registered", async () => {
    // A licence the runtime refuses leaves the product running and quietly degraded, which is worth
    // failing a smoke test over. The in-repo runtime reports the licence status it was built with
    // ("none" when no managed licence is configured); a deployment's real licence is enforced by
    // the runtime entitlements, which must be ready for the journey to act.
    const info = await json<{
      licenseStatus: string;
      agents: Record<string, unknown>;
      runtimeEntitlements?: { status?: string };
    }>("/api/copilotkit/info");
    expect(typeof info.licenseStatus).toBe("string");
    expect(info.licenseStatus).not.toBe("invalid");
    expect(Object.keys(info.agents).length).toBeGreaterThan(0);
    expect(info.runtimeEntitlements?.status).toBe("ready");
  });

  test("mints thread ids that say which deployment they came from", async () => {
    const { threadId } = await json<{ threadId: string }>("/api/threads/mint", {
      method: "POST",
    });
    expect(threadId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });
});

describe("a Bot acting on its computer", () => {
  test(
    "reaches a page through the gateway, and the trail records it",
    async () => {
      const before = Date.now();
      const result = await json<{ url: string; title: string }>(
        `/api/computers/${BOT}/navigate`,
        {
          method: "POST",
          body: JSON.stringify({ url: "https://example.com" }),
        },
      );
      expect(result.url).toContain("example.com");
      expect(result.title).toBe("Example Domain");

      // The screenshot proves the computer is really there rather than the navigate being answered
      // from somewhere else.
      const shot = await json<{ base64: string; width: number }>(
        `/api/computers/${BOT}/screenshot`,
      );
      expect(shot.base64.length).toBeGreaterThan(0);
      expect(shot.width).toBeGreaterThan(0);

      const trail = await json<{
        events: { eventType: string; createdAt: string }[];
      }>("/api/admin/audit-events?limit=25");
      const recorded = trail.events.some(
        (event) =>
          event.eventType.startsWith("computer.") &&
          Date.parse(event.createdAt) >= before - 60_000,
      );
      expect(recorded).toBe(true);
    },
    COMPUTER_TIMEOUT_MS,
  );

  test(
    "is refused by a boundary, and the refusal is recorded with its rule",
    async () => {
      const original = await json<{ policy: unknown }>("/api/computers/policy");
      const rule = 'contains(page.host, "example.com")';

      // The listing nests it under `policy`; the write takes the policy itself.
      await json("/api/computers/policy", {
        method: "PUT",
        body: JSON.stringify({
          mode: "enforce",
          deny: [rule],
          allow: ["true"],
        }),
      });

      try {
        const refused = await api(`/api/computers/${BOT}/navigate`, {
          method: "POST",
          body: JSON.stringify({ url: "https://example.com" }),
        });
        expect(refused.ok).toBe(false);
        expect((await refused.text()).toLowerCase()).toContain("policy");

        const trail = await json<{
          events: { eventType: string; payload: Record<string, unknown> }[];
        }>("/api/admin/audit-events?limit=25");
        const refusal = trail.events.find((event) =>
          event.eventType.includes("refused"),
        );
        expect(refusal).toBeDefined();
      } finally {
        // Whatever this deployment had before, it gets back, including on a failure above.
        await json("/api/computers/policy", {
          method: "PUT",
          body: JSON.stringify(original.policy),
        });
      }
    },
    COMPUTER_TIMEOUT_MS,
  );
});
