import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { like } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { createDatabase } from "../src/db/client";
import { agents, mcpServers, mcpTools, pluginGrants } from "../src/db/schema";
import { createPluginRoutes } from "../src/plugins/routes";
import {
  familyOf,
  READ_SAFE_TOOL_FAMILIES,
  toolFamiliesForBot,
} from "../src/plugins/tool-families";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const SUITE = "tool-families-test";
const AGENT = `agent_${SUITE}`;
const SERVER = `rea_${SUITE}`;

beforeAll(async () => {
  await database.delete(agents).where(like(agents.id, `${AGENT}%`));
  await database.delete(mcpServers).where(like(mcpServers.id, `${SERVER}%`));
  await database.insert(agents).values({
    id: AGENT,
    name: "REA Bot",
    type: "built_in",
    configuration: {},
  });
  await database.insert(mcpServers).values({
    id: SERVER,
    title: "REA",
    vendor: "REA",
    url: "http://127.0.0.1:9999/mcp",
    kind: "first-party",
  });
  await database.insert(mcpTools).values([
    { serverId: SERVER, name: "session_open", description: "Open a session" },
    { serverId: SERVER, name: "session_close", description: "Close" },
    {
      serverId: SERVER,
      name: "frida_attach",
      description: "Inject",
      effect: "write",
    },
  ]);
  await database.insert(pluginGrants).values({
    kind: "mcp",
    ref: `${SERVER}/session_open`,
    agentId: AGENT,
  });
});

afterAll(async () => {
  await database.delete(agents).where(like(agents.id, `${AGENT}%`));
  await database.delete(mcpServers).where(like(mcpServers.id, `${SERVER}%`));
  await database.$client.close();
});

describe("per-bot tool families", () => {
  test("groups tools by family prefix with read-safe first and grant counts", async () => {
    expect(familyOf("session_open")).toBe("session");
    expect(READ_SAFE_TOOL_FAMILIES.has("frida")).toBe(false);
    const families = await toolFamiliesForBot(database, AGENT, SERVER);
    expect(families.map((family) => family.family)).toEqual([
      "session",
      "frida",
    ]);
    const session = families[0]!;
    expect(session).toMatchObject({
      label: "Sessions",
      readSafe: true,
      grantedCount: 1,
      total: 2,
      granted: true,
    });
    expect(
      session.tools.find((tool) => tool.name === "session_open"),
    ).toMatchObject({ ref: `${SERVER}/session_open`, granted: true });
    expect(
      session.tools.find((tool) => tool.name === "session_close"),
    ).toMatchObject({ granted: false });
    const frida = families[1]!;
    expect(frida).toMatchObject({
      readSafe: false,
      granted: false,
      grantedCount: 0,
    });
    expect(frida.tools[0]!.effect).toBe("write");
  });

  test("unknown server answers an empty list, never an error", async () => {
    expect(
      await toolFamiliesForBot(database, AGENT, `${SERVER}-missing`),
    ).toEqual([]);
  });

  test("route enforces bot access and requires ?server=", async () => {
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      context,
      next,
    ) => {
      context.set("actor", {
        id: `user_${SUITE}`,
        email: `user_${SUITE}@example.test`,
        role: "user",
      });
      await next();
    };
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/plugins",
      createPluginRoutes(
        {} as never,
        requireUser,
        async (_actor, agentId) => agentId === AGENT,
        undefined,
        undefined,
        undefined,
        (agentId, serverId) => toolFamiliesForBot(database, agentId, serverId),
      ),
    );

    const denied = await app.request(
      `/api/plugins/for/other-bot/tool-families?server=${SERVER}`,
    );
    expect(denied.status).toBe(404);

    const missing = await app.request(
      `/api/plugins/for/${AGENT}/tool-families`,
    );
    expect(missing.status).toBe(400);

    const ok = await app.request(
      `/api/plugins/for/${AGENT}/tool-families?server=${SERVER}`,
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      families: { family: string; grantedCount: number }[];
    };
    expect(body.families.map((family) => family.family)).toEqual([
      "session",
      "frida",
    ]);
  });
});
