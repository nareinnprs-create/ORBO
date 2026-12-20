import { describe, expect, test } from "bun:test";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import { Hono } from "hono";
import type { AuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import {
  createPasskeyProxyRoutes,
  createPasskeyRoutes,
} from "../src/auth/passkey-routes";
import {
  createWebAuthnVerifier,
  mintChallenge,
  type PasskeyRecord,
  type PasskeyStore,
  type PasskeyVerifier,
} from "../src/auth/passkeys";

/**
 * G39: the real node:crypto WebAuthn verifier. Keypairs and attestations are generated here, so
 * the whole challenge -> register -> sign-in path runs without a browser: registration checks the
 * attestation and stores the COSE public key; an assertion is signed with the private key and
 * verified against the stored key.
 */

const RP_ID = "orbo.example";
const ORIGIN = "https://orbo.example";

/* ------------------------------ CBOR encoding for fixtures ------------------------------ */

function cborHead(major: number, length: number): Buffer {
  const m = major << 5;
  if (length < 24) return Buffer.from([m | length]);
  if (length < 0x100) return Buffer.from([m | 24, length]);
  if (length < 0x10000)
    return Buffer.from([m | 25, length >> 8, length & 0xff]);
  const out = Buffer.alloc(5);
  out[0] = m | 26;
  out.writeUInt32BE(length, 1);
  return out;
}

function cborEncode(value: unknown): Buffer {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 0) return cborHead(0, value);
    if (Number.isInteger(value)) return cborHead(1, -1 - value);
    throw new Error("unsupported number");
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (value instanceof Buffer) {
    return Buffer.concat([cborHead(2, value.length), value]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([
      cborHead(4, value.length),
      ...value.map((item) => cborEncode(item)),
    ]);
  }
  if (value instanceof Map) {
    const entries = [...value.entries()];
    return Buffer.concat([
      cborHead(5, entries.length),
      ...entries.flatMap(([k, v]) => [cborEncode(k), cborEncode(v)]),
    ]);
  }
  throw new Error("unsupported cbor value");
}

/* ------------------------------------ fixtures ------------------------------------ */

type Algorithm = "ES256" | "RS256" | "EdDSA";

type Credential = {
  privateKey: KeyObject;
  credentialId: Buffer;
  coseKey: Buffer;
  alg: number;
  counter: number;
};

function keyMaterial(algorithm: Algorithm): {
  privateKey: KeyObject;
  coseKey: Buffer;
} {
  if (algorithm === "ES256") {
    const { privateKey, publicKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const jwk = publicKey.export({ format: "jwk" }) as {
      x?: string;
      y?: string;
    };
    const x = Buffer.from(jwk.x ?? "", "base64url");
    const y = Buffer.from(jwk.y ?? "", "base64url");
    return {
      privateKey,
      coseKey: cborEncode(
        new Map<number, unknown>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, x],
          [-3, y],
        ]),
      ),
    };
  }
  if (algorithm === "RS256") {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = publicKey.export({ format: "jwk" }) as {
      n?: string;
      e?: string;
    };
    const n = Buffer.from(jwk.n ?? "", "base64url");
    const e = Buffer.from(jwk.e ?? "", "base64url");
    return {
      privateKey,
      coseKey: cborEncode(
        new Map<number, unknown>([
          [1, 3],
          [3, -257],
          [-1, n],
          [-2, e],
        ]),
      ),
    };
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x?: string };
  const x = Buffer.from(jwk.x ?? "", "base64url");
  return {
    privateKey,
    coseKey: cborEncode(
      new Map<number, unknown>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, x],
      ]),
    ),
  };
}

function newCredential(algorithm: Algorithm): Credential {
  const { privateKey, coseKey } = keyMaterial(algorithm);
  return {
    privateKey,
    credentialId: randomBytes(16),
    coseKey,
    alg: algorithm === "ES256" ? -7 : algorithm === "RS256" ? -257 : -8,
    counter: 0,
  };
}

function b64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

function rpIdHash(rpId = RP_ID): Buffer {
  return createHash("sha256").update(rpId, "utf8").digest();
}

/** Attested credential data: rpIdHash, flags (UP|AT), counter 0, aaguid, credId, COSE key. */
function registrationAuthData(credential: Credential): Buffer {
  const aaguid = Buffer.alloc(16);
  const idLength = Buffer.alloc(2);
  idLength.writeUInt16BE(credential.credentialId.length, 0);
  return Buffer.concat([
    rpIdHash(),
    Buffer.from([0x41]),
    Buffer.alloc(4),
    aaguid,
    idLength,
    credential.credentialId,
    credential.coseKey,
  ]);
}

function registrationResponse(
  credential: Credential,
  input: { challenge: string; origin?: string; type?: string; rpId?: string },
) {
  const clientData = {
    type: input.type ?? "webauthn.create",
    challenge: input.challenge,
    origin: input.origin ?? ORIGIN,
  };
  const clientDataBytes = Buffer.from(JSON.stringify(clientData), "utf8");
  const authData =
    input.rpId && input.rpId !== RP_ID
      ? Buffer.concat([
          rpIdHash(input.rpId),
          registrationAuthData(credential).subarray(32),
        ])
      : registrationAuthData(credential);
  const attestationObject = cborEncode(
    new Map<unknown, unknown>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]),
  );
  return {
    id: b64url(credential.credentialId),
    rawId: b64url(credential.credentialId),
    type: "public-key",
    response: {
      clientDataJSON: b64url(clientDataBytes),
      attestationObject: b64url(attestationObject),
    },
  };
}

function assertionResponse(
  credential: Credential,
  input: {
    challenge: string;
    origin?: string;
    type?: string;
    counter?: number;
    rpId?: string;
    tamper?: boolean;
  },
) {
  const counter = input.counter ?? credential.counter + 1;
  const clientData = {
    type: input.type ?? "webauthn.get",
    challenge: input.challenge,
    origin: input.origin ?? ORIGIN,
  };
  const clientDataBytes = Buffer.from(JSON.stringify(clientData), "utf8");
  const authData = Buffer.concat([
    rpIdHash(input.rpId ?? RP_ID),
    Buffer.from([0x05]),
    (() => {
      const buffer = Buffer.alloc(4);
      buffer.writeUInt32BE(counter, 0);
      return buffer;
    })(),
  ]);
  const signed = Buffer.concat([
    authData,
    createHash("sha256").update(clientDataBytes).digest(),
  ]);
  let signature: Buffer;
  if (credential.alg === -7) {
    signature = sign("sha256", signed, {
      key: credential.privateKey,
      dsaEncoding: "der",
    });
  } else if (credential.alg === -257) {
    signature = sign("sha256", signed, credential.privateKey);
  } else {
    signature = sign(null, signed, credential.privateKey);
  }
  if (input.tamper) signature = Buffer.from(signature); // replaced below when tampering
  if (input.tamper) {
    // Flip the last byte so the signature no longer verifies.
    const last = signature.length - 1;
    signature[last] = (signature[last] ?? 0) ^ 0xff;
  }
  return {
    id: b64url(credential.credentialId),
    rawId: b64url(credential.credentialId),
    type: "public-key",
    response: {
      authenticatorData: b64url(authData),
      clientDataJSON: b64url(clientDataBytes),
      signature: b64url(signature),
    },
  };
}

/* --------------------------------- in-memory store --------------------------------- */

function memoryPasskeyStore(): PasskeyStore {
  const records: PasskeyRecord[] = [];
  const challenges = new Map<
    string,
    {
      id: string;
      userId: string;
      purpose: string;
      rpId: string;
      origin: string;
      expiresAt: number;
      consumed: boolean;
    }
  >();
  const challengeKey = (userId: string, purpose: string, challenge: string) =>
    `${userId}:${purpose}:${challenge}`;
  return {
    async list(userId) {
      return records.filter((row) => row.userId === userId);
    },
    async issueChallenge(input) {
      const expiresAt = Date.now() + 300_000;
      const key = challengeKey(input.userId, input.purpose, input.challenge);
      if (!challenges.has(key)) {
        challenges.set(key, {
          id: crypto.randomUUID(),
          ...input,
          expiresAt,
          consumed: false,
        });
      }
      return {
        challenge: input.challenge,
        expiresAt: new Date(expiresAt).toISOString(),
      };
    },
    async consumeChallenge(input) {
      const row = challenges.get(
        challengeKey(input.userId, input.purpose, input.challenge),
      );
      if (!row || row.consumed || row.expiresAt <= Date.now()) return null;
      row.consumed = true;
      return { rpId: row.rpId, origin: row.origin };
    },
    async consumeSignInChallenge(challenge) {
      const row = [...challenges.values()].find(
        (candidate) =>
          candidate.purpose === "assert" &&
          candidate.challenge === challenge &&
          !candidate.consumed &&
          candidate.expiresAt > Date.now(),
      );
      if (!row) return null;
      row.consumed = true;
      return { userId: row.userId, rpId: row.rpId, origin: row.origin };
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

function auditFake(): AuditStore & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    async insert(event: { eventType: string }) {
      events.push(event.eventType);
    },
  } as unknown as AuditStore & { events: string[] };
}

const MEMBER = {
  id: "member-1",
  email: "member@orbo.test",
  name: "Member",
  role: "user" as const,
};

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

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
      { store, verifier, publicUrl: ORIGIN, auditStore: audit },
      requireUser,
    ),
  );
  app.route(
    "/api/computers/passkey",
    createPasskeyProxyRoutes(
      { store, verifier, publicUrl: ORIGIN, auditStore: audit },
      requireUser,
      async () => true,
    ),
  );
  return { app, audit };
}

async function registerViaApi(
  app: Hono<{ Variables: AppVariables }>,
  credential: Credential,
  options: { origin?: string; rpId?: string } = {},
): Promise<Response> {
  const issued = (await (
    await app.request("/api/passkeys/register/options", { method: "POST" })
  ).json()) as { challenge: string };
  return app.request(
    "/api/passkeys/register",
    json("POST", {
      challenge: issued.challenge,
      name: "Laptop",
      response: registrationResponse(credential, {
        challenge: issued.challenge,
        ...options,
      }),
    }),
  );
}

/* -------------------------------------- tests -------------------------------------- */

describe("G39 real WebAuthn verifier", () => {
  test("registration attestation is checked and the COSE key stored as PEM", async () => {
    const verifier = createWebAuthnVerifier();
    const credential = newCredential("ES256");
    const challenge = mintChallenge();
    const stored = await verifier.register({
      challenge,
      response: registrationResponse(credential, { challenge }),
      expectedOrigin: ORIGIN,
      rpId: RP_ID,
    });
    expect(stored).not.toBeNull();
    expect(stored?.credentialId).toBe(b64url(credential.credentialId));
    expect(stored?.counter).toBe(0);
    // The stored key is a usable public key for the credential's private key.
    expect(createPublicKey(stored?.publicKey ?? "").asymmetricKeyType).toBe(
      "ec",
    );
  });

  test("registration refuses wrong origin, wrong challenge, wrong rpId and wrong type", async () => {
    const verifier = createWebAuthnVerifier();
    const credential = newCredential("ES256");
    const challenge = mintChallenge();
    const cases: Record<string, unknown> = {
      origin: registrationResponse(credential, {
        challenge,
        origin: "https://evil.example",
      }),
      challenge: registrationResponse(credential, { challenge: "other" }),
      rpId: registrationResponse(credential, {
        challenge,
        rpId: "evil.example",
      }),
      type: registrationResponse(credential, {
        challenge,
        type: "webauthn.get",
      }),
    };
    for (const [label, response] of Object.entries(cases)) {
      const stored = await verifier.register({
        challenge,
        response,
        expectedOrigin: ORIGIN,
        rpId: RP_ID,
      });
      expect([label, stored]).toEqual([label, null]);
    }
  });

  test("ES256, RS256 and EdDSA assertions verify against the registered key", async () => {
    const verifier = createWebAuthnVerifier();
    for (const algorithm of ["ES256", "RS256", "EdDSA"] as const) {
      const credential = newCredential(algorithm);
      const challenge = mintChallenge();
      const stored = await verifier.register({
        challenge,
        response: registrationResponse(credential, { challenge }),
        expectedOrigin: ORIGIN,
        rpId: RP_ID,
      });
      expect([algorithm, stored !== null]).toEqual([algorithm, true]);
      const verified = await verifier.assert({
        challenge,
        credentialId: stored?.credentialId ?? "",
        publicKey: stored?.publicKey ?? "",
        response: assertionResponse(credential, { challenge }),
        expectedOrigin: ORIGIN,
        rpId: RP_ID,
      });
      expect([algorithm, verified?.counter]).toEqual([algorithm, 1]);
      expect(verified?.assertion?.type).toBe("public-key");
    }
  });

  test("a tampered signature, wrong origin or wrong challenge does not verify", async () => {
    const verifier = createWebAuthnVerifier();
    const credential = newCredential("ES256");
    const challenge = mintChallenge();
    const stored = await verifier.register({
      challenge,
      response: registrationResponse(credential, { challenge }),
      expectedOrigin: ORIGIN,
      rpId: RP_ID,
    });
    const base = {
      challenge,
      credentialId: stored?.credentialId ?? "",
      publicKey: stored?.publicKey ?? "",
      expectedOrigin: ORIGIN,
      rpId: RP_ID,
    };
    expect(
      await verifier.assert({
        ...base,
        response: assertionResponse(credential, { challenge, tamper: true }),
      }),
    ).toBeNull();
    expect(
      await verifier.assert({
        ...base,
        response: assertionResponse(credential, {
          challenge,
          origin: "https://evil.example",
        }),
      }),
    ).toBeNull();
    expect(
      await verifier.assert({
        ...base,
        response: assertionResponse(credential, { challenge: "other" }),
      }),
    ).toBeNull();
    // A key that is not the registered one cannot sign for it.
    const other = newCredential("ES256");
    expect(
      await verifier.assert({
        ...base,
        response: assertionResponse(other, { challenge }),
      }),
    ).toBeNull();
  });

  test("challenge -> register -> sign-in -> session cookie (mocked E2E)", async () => {
    const store = memoryPasskeyStore();
    const { app, audit } = appWith(store, createWebAuthnVerifier());
    const credential = newCredential("ES256");

    const registered = await registerViaApi(app, credential);
    expect(registered.status).toBe(201);

    // Sign-in step 1: a challenge for the account.
    const options = (await (
      await app.request(
        "/api/passkeys/sign-in/options",
        json("POST", { email: MEMBER.email }),
      )
    ).json()) as { challenge: string; rpId: string };
    expect(options.rpId).toBe(RP_ID);

    // A completeSignIn seam issues a session (in production this is Better Auth's issuer).
    const appWithSignIn = new Hono<{ Variables: AppVariables }>();
    appWithSignIn.route(
      "/api/passkeys",
      createPasskeyRoutes(
        {
          store,
          verifier: createWebAuthnVerifier(),
          publicUrl: ORIGIN,
          auditStore: audit,
          completeSignIn: async ({ userId }) => ({
            user: { id: userId, email: MEMBER.email },
            session: { id: "sess-1", userId },
            setCookie:
              "better-auth.session_token=signed-token; Path=/; HttpOnly; SameSite=Lax",
          }),
        },
        async (context, next) => {
          context.set("actor", MEMBER);
          await next();
        },
      ),
    );
    const verified = await appWithSignIn.request(
      "/api/passkeys/sign-in/verify",
      json("POST", {
        challenge: options.challenge,
        credentialId: b64url(credential.credentialId),
        response: assertionResponse(credential, {
          challenge: options.challenge,
        }),
      }),
    );
    expect(verified.status).toBe(200);
    expect(verified.headers.get("set-cookie")).toContain(
      "better-auth.session_token=signed-token",
    );
    const body = (await verified.json()) as {
      verified: boolean;
      user: { id: string };
      session: { userId: string };
    };
    expect(body.verified).toBe(true);
    expect(body.user.id).toBe(MEMBER.id);
    expect(body.session.userId).toBe(MEMBER.id);

    // Replaying the same challenge is refused.
    const replay = await appWithSignIn.request(
      "/api/passkeys/sign-in/verify",
      json("POST", {
        challenge: options.challenge,
        credentialId: b64url(credential.credentialId),
        response: assertionResponse(credential, {
          challenge: options.challenge,
        }),
      }),
    );
    expect(replay.status).toBe(400);
  });

  test("discoverable sign-in (no email) works and the sandbox proxy serves a signed assertion", async () => {
    const store = memoryPasskeyStore();
    const verifier = createWebAuthnVerifier();
    const { app, audit } = appWith(store, verifier);
    const credential = newCredential("EdDSA");
    expect((await registerViaApi(app, credential)).status).toBe(201);

    // Discoverable sign-in: no email, challenge stored under the discoverable marker.
    const options = (await (
      await app.request("/api/passkeys/sign-in/options", json("POST", {}))
    ).json()) as { challenge: string; allowCredentials: unknown[] };
    expect(options.allowCredentials).toEqual([]);
    const withSignIn = new Hono<{ Variables: AppVariables }>();
    withSignIn.route(
      "/api/passkeys",
      createPasskeyRoutes(
        {
          store,
          verifier,
          publicUrl: ORIGIN,
          completeSignIn: async ({ userId }) => ({ user: { id: userId } }),
        },
        async (context, next) => {
          context.set("actor", MEMBER);
          await next();
        },
      ),
    );
    const verified = await withSignIn.request(
      "/api/passkeys/sign-in/verify",
      json("POST", {
        challenge: options.challenge,
        credentialId: b64url(credential.credentialId),
        response: assertionResponse(credential, {
          challenge: options.challenge,
        }),
      }),
    );
    expect(verified.status).toBe(200);

    // The sandbox proxy verifies a page assertion with the same real verifier: a signed assertion
    // response over the page's challenge is accepted once and then refused as replayed.
    const pageChallenge = mintChallenge();
    const assertionResponseBody = assertionResponse(credential, {
      challenge: pageChallenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    const body = {
      botId: "bot-1",
      origin: ORIGIN,
      publicKey: {
        challenge: pageChallenge,
        rpId: RP_ID,
        allowCredentials: [{ id: b64url(credential.credentialId) }],
      },
      response: assertionResponseBody,
    };
    const first = await app.request(
      "/api/computers/passkey/assertion",
      json("POST", body),
    );
    expect(first.status).toBe(200);
    const served = (await first.json()) as {
      type: string;
      id: string;
      response: { signature: string };
    };
    expect(served.type).toBe("public-key");
    expect(served.id).toBe(b64url(credential.credentialId));
    expect(audit.events).toContain("passkey.assertion_served");
    // The served assertion verifies against the stored key, for the page's challenge.
    const stored = await store.findByCredentialId(
      b64url(credential.credentialId),
    );
    const checked = await verifier.assert({
      challenge: pageChallenge,
      credentialId: stored?.credentialId ?? "",
      publicKey: stored?.publicKey ?? "",
      response: served,
      expectedOrigin: ORIGIN,
      rpId: RP_ID,
    });
    expect(checked).not.toBeNull();

    // The same page challenge is refused the second time.
    const replayed = await app.request(
      "/api/computers/passkey/assertion",
      json("POST", body),
    );
    expect(replayed.status).toBe(409);
  });

  test("a registration that fails verification stores nothing", async () => {
    const store = memoryPasskeyStore();
    const { app } = appWith(store, createWebAuthnVerifier());
    const credential = newCredential("ES256");
    const issued = (await (
      await app.request("/api/passkeys/register/options", { method: "POST" })
    ).json()) as { challenge: string };
    const refused = await app.request(
      "/api/passkeys/register",
      json("POST", {
        challenge: issued.challenge,
        name: "Laptop",
        response: registrationResponse(credential, {
          challenge: issued.challenge,
          origin: "https://evil.example",
        }),
      }),
    );
    expect(refused.status).toBe(400);
    expect(await store.list(MEMBER.id)).toEqual([]);
  });
});
