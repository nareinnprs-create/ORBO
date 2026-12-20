import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type {
  EnterpriseSettingsStore,
  ServiceAccount,
} from "../src/admin/enterprise-store";
import type { AppVariables } from "../src/auth/guards";
import {
  allowServiceAccount,
  isServiceAccountActor,
  resolveServiceAccount,
  serviceAccountRefusal,
  serviceAccountTokenFrom,
} from "../src/auth/service-account";

/** G38: a service account is a non-human actor with a scoped bearer token. */
const ACCOUNT: ServiceAccount = {
  id: "sa-1",
  name: "CI bot",
  description: null,
  ownerUserId: null,
  tokenPrefix: "obot_agt_abc",
  scopes: ["read"],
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

describe("G38 service accounts", () => {
  test("the token is read from either header", () => {
    expect(
      serviceAccountTokenFrom(new Headers({ authorization: "Bearer abc" })),
    ).toBe("abc");
    expect(
      serviceAccountTokenFrom(
        new Headers({ "x-orbo-service-account": " xyz " }),
      ),
    ).toBe("xyz");
    expect(serviceAccountTokenFrom(new Headers())).toBeNull();
  });

  test("refusals name the missing scope or disabled account", () => {
    expect(serviceAccountRefusal(ACCOUNT, "read")).toBeNull();
    expect(serviceAccountRefusal(ACCOUNT, "write")).toContain('"write"');
    expect(
      serviceAccountRefusal({ ...ACCOUNT, enabled: false }, "read"),
    ).toContain("disabled");
    expect(serviceAccountRefusal(null, "read")).toContain("not valid");
  });

  test("resolving a token returns only the enabled account; a wrong token is null", async () => {
    const settings = settingsWith(ACCOUNT);
    expect(
      await resolveServiceAccount(
        settings,
        new Headers({ authorization: "Bearer obot_agt_good" }),
      ),
    ).toMatchObject({
      id: "sa-1",
    });
    expect(
      await resolveServiceAccount(
        settings,
        new Headers({ authorization: "Bearer obot_agt_bad" }),
      ),
    ).toBeNull();
    expect(await resolveServiceAccount(settings, new Headers())).toBeNull();
  });

  test("middleware admits a scoped service account as a plain user and refuses a wrong scope", async () => {
    const app = new Hono<{ Variables: AppVariables }>();
    const requireUser = async () =>
      new Response(JSON.stringify({ error: "person only" }), { status: 401 });
    app.get(
      "/read",
      allowServiceAccount(settingsWith(ACCOUNT), requireUser as never, "read"),
      (context) => context.json({ actor: context.var.actor }),
    );
    app.get(
      "/write",
      allowServiceAccount(settingsWith(ACCOUNT), requireUser as never, "write"),
      (context) => context.json({ actor: context.var.actor }),
    );
    const ok = await app.request("/read", {
      headers: { authorization: "Bearer obot_agt_good" },
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { actor: { id: string; role: string } };
    expect(body.actor.id).toBe("service-account:sa-1");
    expect(body.actor.role).toBe("user");
    expect(isServiceAccountActor(body.actor.id)).toBe(true);

    const denied = await app.request("/write", {
      headers: { authorization: "Bearer obot_agt_good" },
    });
    expect(denied.status).toBe(401);
    const person = await app.request("/read");
    expect(person.status).toBe(401);
  });
});
