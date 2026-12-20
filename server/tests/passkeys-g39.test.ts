import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import {
  createPasskeyProxyRoutes,
  createPasskeyRoutes,
} from "../src/auth/passkey-routes";
import {
  challengeFromPage,
  decodeBase64url,
  mintChallenge,
  type PasskeyRecord,
  type PasskeyStore,
  type PasskeyVerifier,
  relyingParty,
} from "../src/auth/passkeys";

/**
 * G39: passkey registration challenge/verify, the one-time challenge rule, and the sandbox
 * passkey proxy consumed by agent-orbo-computer's passkey-store responder.
 */
const MEMBER = {
  id: "member-1",
  email: "member@orbo.test",
  name: "Member",
  role: "user" as const,
};

function fakePasskeyStore(): PasskeyStore & {
  challenges: Map<string, unknown>;
} {
  const records: PasskeyRecord[] = [];
  const challenges = new Map<
    string,
    { userId: string; purpose: string; rpId: string; origin: string }
  >();
  const consumed = new Set<string>();
  return {
    challenges,
    async list(userId) {
      return records.filter((row) => row.userId === userId);
    },
    async issueChallenge(input) {
      const key = `${input.userId}:${input.purpose}:${input.challenge}`;
      if (consumed.has(key))
        return {
          challenge: input.challenge,
          expiresAt: new Date(0).toISOString(),
        };
      challenges.set(key, {
        userId: input.userId,
        purpose: input.purpose,
        rpId: input.rpId,
        origin: input.origin,
      });
      return {
        challenge: input.challenge,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      };
    },
    async consumeChallenge(input) {
      const key = `${input.userId}:${input.purpose}:${input.challenge}`;
      const found = challenges.get(key);
      if (!found) return null;
      // A page challenge the proxy re-issued for the same assertion is single-use: once the
      // assertion has been served, a replayed request must not mint a fresh one. The fake mirrors
      // the real store's consumed-challenge lookup: a consumed row still exists but is refused.
      if (consumed.has(key)) return null;
      consumed.add(key);
      return { rpId: found.rpId, origin: found.origin };
    },
    async register(input) {
      const record: PasskeyRecord = {
        id: `pk-${records.length + 1}`,
        userId: input.userId,
        name: input.name,
        credentialId: input.credentialId,
        publicKey: input.publicKey,
        counter: input.counter,
        transports: input.transports ?? [],
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      records.push(record);
      return record;
    },
    async remove(userId, id) {
      const index = records.findIndex(
        (row) => row.userId === userId && row.id === id,
      );
      if (index === -1) return false;
      records.splice(index, 1);
      return true;
    },
    async findByCredentialId(credentialId) {
      return records.find((row) => row.credentialId === credentialId) ?? null;
    },
    async credentialsFor(userId, allowCredentials) {
      const mine = records.filter((row) => row.userId === userId);
      if (!allowCredentials || allowCredentials.length === 0) return mine;
      return mine.filter(
        (row) =>
          allowCredentials.includes(row.credentialId) ||
          allowCredentials.includes(row.id),
      );
    },
    async touch(id, counter) {
      const found = records.find((row) => row.id === id);
      if (found) {
        found.counter = counter;
        found.lastUsedAt = new Date().toISOString();
      }
    },
    async purgeExpiredChallenges() {
      return 0;
    },
  };
}

/** A verifier that accepts anything and signs a fixed assertion for the proxy test. */
function fakeVerifier(): PasskeyVerifier {
  return {
    async register(input) {
      if (input.challenge !== "good-challenge") return null;
      return { credentialId: "cred-1", publicKey: "pub-1", counter: 0 };
    },
    async assert(input) {
      if (
        input.challenge !== Buffer.from("page-challenge").toString("base64url")
      )
        return null;
      return {
        counter: 1,
        assertion: {
          id: "cred-1",
          rawId: "cred-1",
          type: "public-key",
          response: {
            authenticatorData: "AAAA",
            clientDataJSON: "BBBB",
            signature: "CCCC",
          },
        },
      };
    },
  };
}

function auditFake(): AuditStore & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    async insert(event: { eventType: string }) {
      events.push(event.eventType);
    },
  } as unknown as AuditStore & { events: string[] };
}

function appWith(store: PasskeyStore, verifier: PasskeyVerifier) {
  const app = new Hono<{ Variables: AppVariables }>();
  const requireUser = async (
    context: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    context.set("actor", MEMBER);
    await next();
  };
  const audit = auditFake();
  app.route(
    "/api/passkeys",
    createPasskeyRoutes(
      { store, verifier, publicUrl: "https://orbo.example", auditStore: audit },
      requireUser,
    ),
  );
  app.route(
    "/api/computers/passkey",
    createPasskeyProxyRoutes(
      { store, verifier, publicUrl: "https://orbo.example", auditStore: audit },
      requireUser,
      async () => true,
    ),
  );
  return { app, audit };
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("G39 passkeys", () => {
  test("relyingParty derives rpId and origin from the public URL", () => {
    expect(relyingParty("https://orbo.example/app")).toEqual({
      rpId: "orbo.example",
      origin: "https://orbo.example",
    });
    expect(relyingParty(undefined)).toEqual({
      rpId: "localhost",
      origin: "http://localhost",
    });
  });

  test("challenge helpers round-trip base64 and base64url", () => {
    const challenge = mintChallenge();
    expect(decodeBase64url(challenge)).not.toBeNull();
    const standard = Buffer.from(
      decodeBase64url(challenge) as Uint8Array,
    ).toString("base64");
    expect(challengeFromPage(standard)).toBe(challenge);
    expect(challengeFromPage("not base64!")).toBeNull();
  });

  test("registration: challenge, verify, stored; a replayed challenge is refused", async () => {
    const store = fakePasskeyStore();
    const { app, audit } = appWith(store, fakeVerifier());
    const options = (await (
      await app.request("/api/passkeys/register/options", { method: "POST" })
    ).json()) as {
      challenge: string;
      rp: { id: string };
    };
    expect(options.rp.id).toBe("orbo.example");
    // The fake verifier only accepts a fixed challenge, so issue that one through the store.
    await store.issueChallenge({
      userId: MEMBER.id,
      purpose: "register",
      challenge: "good-challenge",
      rpId: "orbo.example",
      origin: "https://orbo.example",
    });
    const registered = await app.request(
      "/api/passkeys/register",
      json("POST", {
        challenge: "good-challenge",
        name: "Laptop",
        response: {},
      }),
    );
    expect(registered.status).toBe(201);
    const list = (await (await app.request("/api/passkeys")).json()) as {
      passkeys: { name: string }[];
    };
    expect(list.passkeys).toHaveLength(1);
    expect(list.passkeys[0]?.name).toBe("Laptop");
    expect(audit.events).toContain("passkey.registered");

    const replay = await app.request(
      "/api/passkeys/register",
      json("POST", {
        challenge: "good-challenge",
        name: "Again",
        response: {},
      }),
    );
    expect(replay.status).toBe(400);
  });

  test("registration fails closed with the default refusing verifier", async () => {
    const store = fakePasskeyStore();
    const { app } = appWith(store, {
      register: async () => null,
      assert: async () => null,
    });
    await store.issueChallenge({
      userId: MEMBER.id,
      purpose: "register",
      challenge: "anything",
      rpId: "orbo.example",
      origin: "https://orbo.example",
    });
    const refused = await app.request(
      "/api/passkeys/register",
      json("POST", { challenge: "anything", response: {} }),
    );
    expect(refused.status).toBe(400);
    expect((await store.list(MEMBER.id)).length).toBe(0);
  });

  test("sandbox proxy: a page challenge is answered once, then refused as replayed", async () => {
    const store = fakePasskeyStore();
    const { app, audit } = appWith(store, fakeVerifier());
    await store.register({
      userId: MEMBER.id,
      name: "Laptop",
      credentialId: "cred-1",
      publicKey: "pub-1",
      counter: 0,
    });
    // The verifier accepts the base64url form of "page-challenge"; the page sends it base64-encoded.
    const pageChallenge = Buffer.from("page-challenge").toString("base64");
    const body = {
      botId: "bot-1",
      origin: "https://bank.example",
      publicKey: { challenge: pageChallenge, rpId: "bank.example" },
    };
    const first = await app.request(
      "/api/computers/passkey/assertion",
      json("POST", body),
    );
    expect(first.status).toBe(200);
    const assertion = (await first.json()) as {
      type: string;
      response: { signature: string };
    };
    expect(assertion.type).toBe("public-key");
    expect(assertion.response.signature).toBe("CCCC");
    expect(audit.events).toContain("passkey.assertion_served");

    const second = await app.request(
      "/api/computers/passkey/assertion",
      json("POST", body),
    );
    expect(second.status).toBe(409);
  });

  test("sandbox proxy refuses a malformed challenge and an account with no passkey", async () => {
    const store = fakePasskeyStore();
    const { app } = appWith(store, fakeVerifier());
    const malformed = await app.request(
      "/api/computers/passkey/assertion",
      json("POST", {
        botId: "bot-1",
        origin: "https://bank.example",
        publicKey: { challenge: "not base64!" },
      }),
    );
    expect(malformed.status).toBe(400);
    const none = await app.request(
      "/api/computers/passkey/assertion",
      json("POST", {
        botId: "bot-1",
        origin: "https://bank.example",
        publicKey: { challenge: Buffer.from("x").toString("base64") },
      }),
    );
    expect(none.status).toBe(404);
  });
});

describe("G39 Apple sign-in config", () => {
  test("apple provider is listed only when APPLE_OAUTH_* is configured", async () => {
    const { configuredAuthProviders } = await import("../src/config");
    expect(
      configuredAuthProviders({
        baseUrl: "https://orbo.example",
        secret: "x".repeat(32),
        trustedOrigins: [],
        initialAdminEmails: [],
        allowedEmailDomains: [],
        apple: { clientId: "com.orbo.web", clientSecret: "signed-jwt" },
      }),
    ).toEqual(["apple"]);
  });
});
