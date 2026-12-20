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
