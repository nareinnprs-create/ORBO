/**
 * G39 - passkey (WebAuthn) credentials held by this deployment, and the sandbox passkey proxy.
 *
 * Better Auth 1.7.14 ships no passkey plugin, so this is the server half of a WebAuthn relying
 * party: challenge issue, one-time consumption and credential storage. Verification of a
 * registration/assertion signature is a pluggable `PasskeyVerifier` (injected in tests, or a
 * deployment's WebAuthn library); the default verifier refuses everything rather than accepting an
 * unverified assertion. Nothing here is a session until the caller's auth layer says so.
 *
 * The sandbox proxy (`POST /api/computers/passkey/assertion`) is what agent-orbo-computer's
 * `passkey-store` responder calls: the Bot's page has no authenticator, so it asks the owner's
 * deployment for an assertion over the challenge. Only a signed-in owner of the Bot, with a
 * registered passkey, gets one; the challenge is single-use.
 */
import {
  createHash,
  createPublicKey,
  verify as verifySignature,
} from "node:crypto";
import { and, desc, eq, gt, isNull, lt } from "drizzle-orm";
import type { Database } from "../db/client";
import { passkeyChallenges, passkeys } from "../db/schema";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type PasskeyRecord = {
  id: string;
  userId: string;
  name: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
};

export type PasskeyAssertionResult = {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle?: string | null;
  };
};

/**
 * Verify a WebAuthn registration or assertion. `register` receives the attestation response the
 * browser produced; `assert` receives the signed assertion. Both return the credential's public
 * key (and counter for an assertion) or null when the proof does not hold.
 */
export type PasskeyVerifier = {
  register(input: {
    challenge: string;
    response: unknown;
    expectedOrigin: string;
    rpId: string;
  }): Promise<{
    credentialId: string;
    publicKey: string;
    counter: number;
  } | null>;
  assert(input: {
    challenge: string;
    credentialId: string;
    publicKey: string;
    response: unknown;
    expectedOrigin: string;
    rpId: string;
  }): Promise<{
    counter: number;
    /** The signed assertion for the page; absent means the verifier only proved the proof. */
    assertion?: PasskeyAssertionResult;
  } | null>;
  /**
   * Sign a page's challenge with the stored key (the sandbox proxy: the Bot's page has no
   * authenticator, so the deployment signs on the owner's behalf after the credential is
   * selected). Optional: a verifier that can only check proofs refuses by omission.
   */
  sign?(input: {
    challenge: string;
    credentialId: string;
    publicKey: string;
    origin: string;
    rpId: string;
  }): Promise<PasskeyAssertionResult | null>;
};

/** Default: refuse everything. A deployment with a real WebAuthn verifier injects it. */
export const refuseAllPasskeys: PasskeyVerifier = {
  async register() {
    return null;
  },
  async assert() {
    return null;
  },
};

/* --------------------------- WebAuthn verifier (node:crypto) --------------------------- */

/** COSE algorithm identifiers: ES256 (-7), RS256 (-257), EdDSA (-8). */
const COSE_ALG = { ES256: -7, RS256: -257, EdDSA: -8 } as const;
const COSE_KTY = { EC2: 2, RSA: 3, OKP: 1 } as const;
/** Node `crypto.verify` algorithm names per COSE alg. */
const NODE_ALG: Record<number, string | null> = {
  [COSE_ALG.ES256]: "sha256",
  [COSE_ALG.RS256]: "sha256",
  [COSE_ALG.EdDSA]: null,
};

const FLAG_UP = 0x01;
const FLAG_AT = 0x40;

function readUint16(buffer: Buffer, offset: number): number {
  return ((buffer[offset] ?? 0) << 8) | (buffer[offset + 1] ?? 0);
}

function readUint32(buffer: Buffer, offset: number): number {
  return (
    (((buffer[offset] ?? 0) << 24) |
      ((buffer[offset + 1] ?? 0) << 16) |
      ((buffer[offset + 2] ?? 0) << 8) |
      (buffer[offset + 3] ?? 0)) >>>
    0
  );
}

/** Minimal CBOR decoder: enough for COSE keys and the attested credential data. */
function decodeCbor(
  buffer: Buffer,
  offset = 0,
): { value: unknown; next: number } | null {
  if (offset >= buffer.length) return null;
  const initial = buffer[offset] ?? 0;
  const major = initial >> 5;
  const additional = initial & 0x1f;
  let cursor = offset + 1;
  let length: number;
  if (additional < 24) length = additional;
  else if (additional === 24) {
    if (cursor >= buffer.length) return null;
    length = buffer[cursor] ?? 0;
    cursor += 1;
  } else if (additional === 25) {
    if (cursor + 2 > buffer.length) return null;
    length = readUint16(buffer, cursor);
    cursor += 2;
  } else if (additional === 26) {
    if (cursor + 4 > buffer.length) return null;
    length = readUint32(buffer, cursor);
    cursor += 4;
  } else if (additional === 27) {
    if (cursor + 8 > buffer.length) return null;
    const high = readUint32(buffer, cursor);
    const low = readUint32(buffer, cursor + 4);
    if (high > 0x1fffff) return null;
    length = high * 0x1_0000_0000 + low;
    cursor += 8;
  } else {
    return null;
  }
  switch (major) {
    case 0:
      return { value: length, next: cursor };
    case 1:
      return { value: -1 - length, next: cursor };
    case 2: {
      if (cursor + length > buffer.length) return null;
      const value = buffer.subarray(cursor, cursor + length);
      return { value, next: cursor + length };
    }
    case 3: {
      if (cursor + length > buffer.length) return null;
      return {
        value: buffer.subarray(cursor, cursor + length).toString("utf8"),
        next: cursor + length,
      };
    }
    case 4: {
      const value: unknown[] = [];
      for (let i = 0; i < length; i += 1) {
        const item = decodeCbor(buffer, cursor);
        if (!item) return null;
        value.push(item.value);
        cursor = item.next;
      }
      return { value, next: cursor };
    }
    case 5: {
      const value = new Map<unknown, unknown>();
      for (let i = 0; i < length; i += 1) {
        const key = decodeCbor(buffer, cursor);
        if (!key) return null;
        const item = decodeCbor(buffer, key.next);
        if (!item) return null;
        value.set(key.value, item.value);
        cursor = item.next;
      }
      return { value, next: cursor };
    }
    case 6: {
      const item = decodeCbor(buffer, cursor);
      if (!item) return null;
      return { value: item.value, next: item.next };
    }
    default:
      return null;
  }
}

type CoseKey = {
  alg: number;
  kty: number;
  crv?: number;
  x?: Buffer;
  y?: Buffer;
  n?: Buffer;
  e?: Buffer;
};

function parseCoseKey(bytes: Buffer): CoseKey | null {
  const decoded = decodeCbor(bytes);
  if (!decoded || !(decoded.value instanceof Map)) return null;
  const map = decoded.value as Map<number, unknown>;
  const kty = map.get(1);
  const alg = map.get(3);
  if (typeof kty !== "number" || typeof alg !== "number") return null;
  if (!(alg in NODE_ALG)) return null;
  const crv = map.get(-1);
  const x = map.get(-2);
  const y = map.get(-3);
  const n = map.get(-1);
  const e = map.get(-2);
  if (kty === COSE_KTY.EC2) {
    if (alg !== COSE_ALG.ES256) return null;
    if (!(x instanceof Buffer) || !(y instanceof Buffer)) return null;
    return { alg, kty, crv: typeof crv === "number" ? crv : undefined, x, y };
  }
  if (kty === COSE_KTY.RSA) {
    if (alg !== COSE_ALG.RS256) return null;
    if (!(n instanceof Buffer) || !(e instanceof Buffer)) return null;
    return { alg, kty, n, e };
  }
  if (kty === COSE_KTY.OKP) {
    if (alg !== COSE_ALG.EdDSA) return null;
    if (!(x instanceof Buffer)) return null;
    return { alg, kty, crv: typeof crv === "number" ? crv : undefined, x };
  }
  return null;
}

/**
 * Rebuild a COSE public key as a PEM SPKI key. Returns null when the key material is not a valid
 * key of the algorithm it claims, so a malformed or unsupported credential never verifies.
 */
function coseKeyToPem(key: CoseKey): string | null {
  try {
    if (key.kty === COSE_KTY.EC2) {
      // P-256 (crv 1), uncompressed point 0x04 || X || Y.
      if (
        key.crv !== 1 ||
        !key.x ||
        !key.y ||
        key.x.length !== 32 ||
        key.y.length !== 32
      )
        return null;
      return createPublicKey({
        key: {
          kty: "EC",
          crv: "P-256",
          x: key.x.toString("base64url"),
          y: key.y.toString("base64url"),
        },
        format: "jwk",
      })
        .export({ type: "spki", format: "pem" })
        .toString();
    }
    if (key.kty === COSE_KTY.RSA) {
      if (!key.n || !key.e) return null;
      return createPublicKey({
        key: {
          kty: "RSA",
          n: key.n.toString("base64url"),
          e: key.e.toString("base64url"),
        },
        format: "jwk",
      })
        .export({ type: "spki", format: "pem" })
        .toString();
    }
    if (key.kty === COSE_KTY.OKP) {
      // Ed25519 (crv 6).
      if (key.crv !== 6 || !key.x || key.x.length !== 32) return null;
      return createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: key.x.toString("base64url") },
        format: "jwk",
      })
        .export({ type: "spki", format: "pem" })
        .toString();
    }
    return null;
  } catch {
    return null;
  }
}

function sha256(input: Buffer): Buffer {
  return createHash("sha256").update(input).digest();
}

function decodeBase64urlBuffer(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const bytes = decodeBase64url(value);
  return bytes ? Buffer.from(bytes) : null;
}

function originOf(clientData: { origin?: unknown }): string | null {
  return typeof clientData.origin === "string" ? clientData.origin : null;
}

function rpIdHashMatches(authData: Buffer, rpId: string): boolean {
  const expected = sha256(Buffer.from(rpId, "utf8"));
  return (
    authData.length >= 37 &&
    expected.length === 32 &&
    authData.subarray(0, 32).equals(expected)
  );
}

function verifyAssertionSignature(
  publicKey: string,
  alg: number,
  signature: Buffer,
  signed: Buffer,
): boolean {
  const nodeAlg = NODE_ALG[alg];
  if (nodeAlg === undefined) return false;
  try {
    const key = createPublicKey(publicKey);
    if (nodeAlg === null) {
      // Ed25519: Node's verify takes no digest algorithm name.
      return verifySignature(null, signed, key, signature);
    }
    return verifySignature(nodeAlg, signed, key, signature);
  } catch {
    return false;
  }
}

/** What the verifier reads out of the stored `publicKey` string. */
function storedKeyAlgorithm(publicKey: string): number | null {
  try {
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType === "ed25519") return COSE_ALG.EdDSA;
    if (key.asymmetricKeyType === "ec") return COSE_ALG.ES256;
    if (key.asymmetricKeyType === "rsa") return COSE_ALG.RS256;
    return null;
  } catch {
    return null;
  }
}

type RegistrationResponse = {
  id?: unknown;
  rawId?: unknown;
  response?: {
    clientDataJSON?: unknown;
    attestationObject?: unknown;
    transports?: unknown;
  };
};

type AssertionResponse = {
  id?: unknown;
  rawId?: unknown;
  response?: {
    authenticatorData?: unknown;
    clientDataJSON?: unknown;
    signature?: unknown;
    userHandle?: unknown;
  };
};

/**
 * A real WebAuthn verifier over node:crypto.
 *
 * Registration checks the attestation's client data (type, challenge, origin), the authenticator
 * data (rpId hash, UP flag, attested credential data), and stores the credential's COSE public key
 * as a PEM SPKI string. Assertion checks the client data (type `webauthn.get`, challenge, origin),
 * the authenticator data (rpId hash, UP flag, signature counter), and the signature over
 * `authenticatorData || SHA-256(clientDataJSON)` with the stored key.
 *
 * Attestation statements are accepted as `none` (or any) because the challenge and origin binding
 * is what this deployment can check; an attacker who does not hold the private key cannot produce
 * a passing assertion either way.
 */
export function createWebAuthnVerifier(): PasskeyVerifier {
  return {
    async register(input) {
      const response = input.response as RegistrationResponse | null;
      const body = response?.response;
      if (!body) return null;
      const clientDataBytes = decodeBase64urlBuffer(body.clientDataJSON);
      const attestationBytes = decodeBase64urlBuffer(body.attestationObject);
      if (!clientDataBytes || !attestationBytes) return null;
      let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
      try {
        clientData = JSON.parse(clientDataBytes.toString("utf8"));
      } catch {
        return null;
      }
      if (clientData.type !== "webauthn.create") return null;
      if (clientData.challenge !== input.challenge) return null;
      if (originOf(clientData) !== input.expectedOrigin) return null;

      const decoded = decodeCbor(attestationBytes);
      if (!decoded || !(decoded.value instanceof Map)) return null;
      const attestation = decoded.value as Map<unknown, unknown>;
      const authData = attestation.get("authData");
      if (!(authData instanceof Buffer)) return null;
      if (!rpIdHashMatches(authData, input.rpId)) return null;
      const flags = authData[32] ?? 0;
      if ((flags & FLAG_UP) === 0) return null;
      if ((flags & FLAG_AT) === 0) return null;
      let cursor = 37;
      // Attested credential data: aaguid (16), credentialIdLength (2), credentialId, COSE key.
      if (cursor + 18 > authData.length) return null;
      cursor += 16;
      const idLength = readUint16(authData, cursor);
      cursor += 2;
      if (idLength === 0 || cursor + idLength > authData.length) return null;
      const credentialIdBytes = authData.subarray(cursor, cursor + idLength);
      cursor += idLength;
      const cose = parseCoseKey(authData.subarray(cursor));
      if (!cose) return null;
      const pem = coseKeyToPem(cose);
      if (!pem) return null;
      return {
        credentialId: credentialIdBytes.toString("base64url"),
        publicKey: pem,
        counter: 0,
      };
    },

    async assert(input) {
      const response = input.response as AssertionResponse | null;
      const body = response?.response;
      if (!body) return null;
      const clientDataBytes = decodeBase64urlBuffer(body.clientDataJSON);
      const authData = decodeBase64urlBuffer(body.authenticatorData);
      const signature = decodeBase64urlBuffer(body.signature);
      if (!clientDataBytes || !authData || !signature) return null;
      let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
      try {
        clientData = JSON.parse(clientDataBytes.toString("utf8"));
      } catch {
        return null;
      }
      if (clientData.type !== "webauthn.get") return null;
      if (clientData.challenge !== input.challenge) return null;
      if (originOf(clientData) !== input.expectedOrigin) return null;
      if (!rpIdHashMatches(authData, input.rpId)) return null;
      const flags = authData[32] ?? 0;
      if ((flags & FLAG_UP) === 0) return null;
      const alg = storedKeyAlgorithm(input.publicKey);
      if (alg === null) return null;
      const signed = Buffer.concat([authData, sha256(clientDataBytes)]);
      if (!verifyAssertionSignature(input.publicKey, alg, signature, signed)) {
        return null;
      }
      const counter = readUint32(authData, 33);
      const presentedId =
        typeof response?.rawId === "string"
          ? response.rawId
          : typeof response?.id === "string"
            ? response.id
            : "";
      if (presentedId && presentedId !== input.credentialId) return null;
      return {
        counter,
        assertion: {
          id: input.credentialId,
          rawId: input.credentialId,
          type: "public-key",
          response: {
            authenticatorData: body.authenticatorData as string,
            clientDataJSON: body.clientDataJSON as string,
            signature: body.signature as string,
            ...(typeof body.userHandle === "string" && body.userHandle
              ? { userHandle: body.userHandle }
              : {}),
          },
        },
      };
    },
  };
}

export function createPasskeyStore(database: Database) {
  return {
    async list(userId: string): Promise<PasskeyRecord[]> {
      const rows = await database
        .select()
        .from(passkeys)
        .where(eq(passkeys.userId, userId))
        .orderBy(desc(passkeys.createdAt));
      return rows.map(mapPasskey);
    },

    async issueChallenge(input: {
      userId: string;
      purpose: "register" | "assert";
      challenge: string;
      rpId: string;
      origin: string;
    }): Promise<{ challenge: string; expiresAt: string }> {
      const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
      await database.insert(passkeyChallenges).values({
        id: crypto.randomUUID(),
        userId: input.userId,
        purpose: input.purpose,
        challenge: input.challenge,
        rpId: input.rpId,
        origin: input.origin,
        expiresAt,
      });
      return { challenge: input.challenge, expiresAt: expiresAt.toISOString() };
    },

    /**
     * Consume a challenge once. A second use, an expired one or another user's is null. A
     * challenge that was ever consumed stays consumed: the lookup includes consumed rows so a
     * page challenge the proxy re-issued for one assertion cannot be replayed.
     */
    async consumeChallenge(input: {
      userId: string;
      purpose: "register" | "assert";
      challenge: string;
    }): Promise<{ rpId: string; origin: string } | null> {
      const [row] = await database
        .select()
        .from(passkeyChallenges)
        .where(
          and(
            eq(passkeyChallenges.userId, input.userId),
            eq(passkeyChallenges.purpose, input.purpose),
            eq(passkeyChallenges.challenge, input.challenge),
            gt(passkeyChallenges.expiresAt, new Date()),
          ),
        )
        .orderBy(desc(passkeyChallenges.createdAt))
        .limit(1);
      if (!row || row.consumedAt) return null;
      const consumed = await database
        .update(passkeyChallenges)
        .set({ consumedAt: new Date() })
        .where(
          and(
            eq(passkeyChallenges.id, row.id),
            isNull(passkeyChallenges.consumedAt),
          ),
        )
        .returning({ id: passkeyChallenges.id });
      if (consumed.length === 0) return null;
      return { rpId: row.rpId, origin: row.origin };
    },

    async register(input: {
      userId: string;
      name: string;
      credentialId: string;
      publicKey: string;
      counter: number;
      transports?: string[];
    }): Promise<PasskeyRecord> {
      const [row] = await database
        .insert(passkeys)
        .values({
          id: crypto.randomUUID(),
          userId: input.userId,
          name: input.name.trim() || "Passkey",
          credentialId: input.credentialId,
          publicKey: input.publicKey,
          counter: Math.max(0, Math.trunc(input.counter)),
          transports: input.transports ?? [],
        })
        .returning();
      if (!row) throw new Error("passkey insert returned no row.");
      return mapPasskey(row);
    },

    async remove(userId: string, id: string): Promise<boolean> {
      const removed = await database
        .delete(passkeys)
        .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
        .returning({ id: passkeys.id });
      return removed.length > 0;
    },

    /** The credential a sign-in assertion names, whoever owns it. */
    async findByCredentialId(
      credentialId: string,
    ): Promise<PasskeyRecord | null> {
      const [row] = await database
        .select()
        .from(passkeys)
        .where(eq(passkeys.credentialId, credentialId))
        .limit(1);
      return row ? mapPasskey(row) : null;
    },

    /**
     * A sign-in challenge is issued before the credential is named (discoverable), so the verify
     * step looks it up by challenge and purpose alone and consumes it once, whichever user it was
     * issued for. Returns the row's user marker and the relying party it was bound to.
     */
    async consumeSignInChallenge(challenge: string): Promise<{
      userId: string;
      rpId: string;
      origin: string;
    } | null> {
      const [row] = await database
        .select()
        .from(passkeyChallenges)
        .where(
          and(
            eq(passkeyChallenges.purpose, "assert"),
            eq(passkeyChallenges.challenge, challenge),
            gt(passkeyChallenges.expiresAt, new Date()),
          ),
        )
        .orderBy(desc(passkeyChallenges.createdAt))
        .limit(1);
      if (!row || row.consumedAt) return null;
      const consumed = await database
        .update(passkeyChallenges)
        .set({ consumedAt: new Date() })
        .where(
          and(
            eq(passkeyChallenges.id, row.id),
            isNull(passkeyChallenges.consumedAt),
          ),
        )
        .returning({ id: passkeyChallenges.id });
      if (consumed.length === 0) return null;
      return { userId: row.userId, rpId: row.rpId, origin: row.origin };
    },

    /** The credentials a page's `allowCredentials` names, restricted to the owner's own. */
    async credentialsFor(
      userId: string,
      allowCredentials?: readonly string[],
    ): Promise<PasskeyRecord[]> {
      const rows = await database
        .select()
        .from(passkeys)
        .where(eq(passkeys.userId, userId));
      const all = rows.map(mapPasskey);
      if (!allowCredentials || allowCredentials.length === 0) return all;
      const allowed = new Set(allowCredentials);
      return all.filter(
        (record) => allowed.has(record.credentialId) || allowed.has(record.id),
      );
    },

    async touch(id: string, counter: number): Promise<void> {
      await database
        .update(passkeys)
        .set({
          counter: Math.max(0, Math.trunc(counter)),
          lastUsedAt: new Date(),
        })
        .where(eq(passkeys.id, id));
    },

    async purgeExpiredChallenges(): Promise<number> {
      const removed = await database
        .delete(passkeyChallenges)
        .where(lt(passkeyChallenges.expiresAt, new Date()))
        .returning({ id: passkeyChallenges.id });
      return removed.length;
    },
  };
}

export type PasskeyStore = ReturnType<typeof createPasskeyStore>;

function mapPasskey(row: typeof passkeys.$inferSelect): PasskeyRecord {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    credentialId: row.credentialId,
    publicKey: row.publicKey,
    counter: Number(row.counter),
    transports: Array.isArray(row.transports) ? row.transports : [],
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
  };
}

/** The WebAuthn challenge: 32 random bytes, base64url (unpadded), as the spec's JSON form wants. */
export function mintChallenge(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return base64url(bytes);
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Decode a base64url challenge (as the page's shim sends it) to bytes. Null when malformed. */
export function decodeBase64url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * The page's shim (agent-orbo-computer/src/passkey.ts) sends a standard-base64 challenge under
 * `publicKey.challenge`. Normalise it to the base64url string this store issues, or null.
 */
export function challengeFromPage(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) && !/^[A-Za-z0-9_-]+$/.test(value))
    return null;
  try {
    const standard = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return base64url(bytes);
  } catch {
    return null;
  }
}

/** The origin and rpId a deployment answers WebAuthn for, from its public address. */
export function relyingParty(publicUrl: string | undefined): {
  rpId: string;
  origin: string;
} {
  if (!publicUrl) return { rpId: "localhost", origin: "http://localhost" };
  try {
    const parsed = new URL(publicUrl);
    return { rpId: parsed.hostname, origin: parsed.origin };
  } catch {
    return { rpId: "localhost", origin: "http://localhost" };
  }
}
