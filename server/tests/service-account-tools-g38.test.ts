import { describe, expect, test } from "bun:test";
import type {
  EnterpriseSettingsStore,
  ServiceAccount,
} from "../src/admin/enterprise-store";
import { mintRunAssertion } from "../src/agents/callback-token";
import { createApp } from "../src/app";
import type { AuditStore } from "../src/audit";
import { loadConfig } from "../src/config";
import type { PluginStore } from "../src/plugins/store";
import { testEnvironment } from "./support/environment";

/**
 * G38: a `tools`-scoped service account may call the agent tool-callback route. The Bot and the
 * person still come from the signed run assertion (a service account cannot invent them); the
 * account only needs the scope, and the call leaves a `service_account.tool_called` audit row.
 */
const ACCOUNT: ServiceAccount = {
  id: "sa-1",
  name: "CI bot",
  description: null,
  ownerUserId: null,
  tokenPrefix: "obot_agt_abc",
  scopes: ["tools"],
  enabled: true,
  createdBy: "admin@orbo.test",
  lastUsedAt: null,
  createdAt: new Date().toISOString(),
};

function settingsWith(account: ServiceAccount | null): EnterpriseSettingsStore {
  return {
    async serviceAccountForToken(token: string) {
      return account && token === "obot_agt_good" ? account : null;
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

function pluginStore(): PluginStore {
  return {
    callTool: async () => ({ text: "ok", isError: false, truncated: false }),
  } as unknown as PluginStore;
}

/** `enterpriseSettings` is position 42, `auditStore` position 12, `pluginStore` position 14. */
function appWith(settings: EnterpriseSettingsStore, audit: AuditStore) {
  const config = loadConfig(testEnvironment());
  const args: unknown[] = new Array(43).fill(undefined);
  args[0] = config;
  args[12] = audit;
  args[14] = pluginStore();
  args[42] = settings;
  return createApp(...(args as Parameters<typeof createApp>));
}

const runAssertion = (config: ReturnType<typeof loadConfig>) =>
  mintRunAssertion(
    { botId: "knowledge", actorId: "usr_7", runId: "run_1" },
    config.keyEncryptionKey,
  );

function toolCall(
  config: ReturnType<typeof loadConfig>,
  headers: Record<string, string>,
) {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      name: "mcp__linear__LINEAR_CREATE_ISSUE",
      args: {},
      run: runAssertion(config),
    }),
  };
}

describe("G38 service-account tool callback", () => {
  const config = loadConfig(testEnvironment());

  test("a tools-scoped service account may call back and the call is audited", async () => {
    const audit = auditFake();
    const app = appWith(settingsWith(ACCOUNT), audit);
    const response = await app.request(
      "http://orbo.local/api/agent-tools/call",
      toolCall(config, { authorization: "Bearer obot_agt_good" }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { text: string; isError: boolean };
    expect(body.isError).toBe(false);
    // The result is wrapped in the untrusted-content envelope the model reads.
    expect(body.text).toContain("ok");
    expect(audit.events.map((event) => event.eventType)).toContain(
      "service_account.tool_called",
    );
    const row = audit.events.find(
      (event) => event.eventType === "service_account.tool_called",
    );
    expect(row?.payload?.tool).toBe("linear/LINEAR_CREATE_ISSUE");
    expect(row?.payload?.actorId).toBe("usr_7");
  });

  test("a token without the tools scope is refused before the tool runs", async () => {
    const audit = auditFake();
    const app = appWith(settingsWith({ ...ACCOUNT, scopes: ["read"] }), audit);
    const response = await app.request(
      "http://orbo.local/api/agent-tools/call",
      toolCall(config, { authorization: "Bearer obot_agt_good" }),
    );
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: string }).error).toContain(
      '"tools"',
    );
    expect(audit.events.map((event) => event.eventType)).not.toContain(
      "service_account.tool_called",
    );
  });

  test("a tools-scoped token without a valid run assertion is refused", async () => {
    const audit = auditFake();
    const app = appWith(settingsWith(ACCOUNT), audit);
    const response = await app.request(
      "http://orbo.local/api/agent-tools/call",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer obot_agt_good",
        },
        body: JSON.stringify({
          name: "mcp__linear__LINEAR_CREATE_ISSUE",
          args: {},
          run: "not-a-signed-assertion",
        }),
      },
    );
    expect(response.status).toBe(401);
  });

  test("an unknown service-account token is refused", async () => {
    const audit = auditFake();
    const app = appWith(settingsWith(ACCOUNT), audit);
    const response = await app.request(
      "http://orbo.local/api/agent-tools/call",
      toolCall(config, { authorization: "Bearer obot_agt_bad" }),
    );
    expect(response.status).toBe(401);
  });
});
