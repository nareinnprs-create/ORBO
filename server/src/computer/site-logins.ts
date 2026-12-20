/**
 * G13 - per-site logins vault for the computer profile.
 *
 * A person keeps a list of sites and usernames here; the computer uses one when a Bot's page is on
 * that exact origin. The password is encrypted with the deployment key (`encryptSecret`, the same
 * envelope `saved_logins` uses) and is decrypted only on the path that types it into the browser.
 *
 * NO PLAINTEXT LEAVES THIS MODULE. The list route returns origin and username only; the password is
 * never returned, never logged and never written to the transcript or audit trail. `siteLogins`
 * shares its shape with `saved_logins` but is its own table because it is scoped for the computer
 * profile (G13) rather than the sign-in form, and carries non-secret `meta` hints.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { decryptSecret, encryptSecret } from "../credentials";
import type { Database } from "../db/client";
import { siteLogins } from "../db/schema/computer";
import { originOf, SignInRefusedError } from "../passwords/types";

export type SiteLoginView = {
  id: string;
  origin: string;
  username: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
};

export type SiteLoginRecord = SiteLoginView & {
  encryptedPassword: string;
  meta: Record<string, unknown>;
};

export type SiteLoginStore = {
  list(ownerUserId: string): Promise<SiteLoginView[]>;
  /** The full record, including the ciphertext, for the computer's fill path only. */
  find(ownerUserId: string, id: string): Promise<SiteLoginRecord | null>;
  forOrigin(ownerUserId: string, origin: string): Promise<SiteLoginRecord[]>;
  add(input: {
    ownerUserId: string;
    origin: string;
    username: string;
    password: string;
    meta?: Record<string, unknown>;
  }): Promise<SiteLoginView>;
  remove(ownerUserId: string, id: string): Promise<boolean>;
  touch(ownerUserId: string, id: string): Promise<void>;
};

function viewOf(row: typeof siteLogins.$inferSelect): SiteLoginView {
  return {
    id: row.id,
    origin: row.origin,
    username: row.username,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
  };
}

function recordOf(row: typeof siteLogins.$inferSelect): SiteLoginRecord {
  return {
    ...viewOf(row),
    encryptedPassword: row.encryptedPassword,
    meta: (row.meta as Record<string, unknown> | null) ?? {},
  };
}

export function createSiteLoginStore(
  database: Database,
  encryptionKey: string,
): SiteLoginStore {
  return {
    async list(ownerUserId) {
      const rows = await database
        .select()
        .from(siteLogins)
        .where(eq(siteLogins.ownerUserId, ownerUserId))
        .orderBy(asc(siteLogins.origin), asc(siteLogins.username));
      return rows.map(viewOf);
    },
    async find(ownerUserId, id) {
      const [row] = await database
        .select()
        .from(siteLogins)
        .where(
          and(eq(siteLogins.ownerUserId, ownerUserId), eq(siteLogins.id, id)),
        )
        .limit(1);
      return row ? recordOf(row) : null;
    },
    async forOrigin(ownerUserId, origin) {
      const rows = await database
        .select()
        .from(siteLogins)
        .where(
          and(
            eq(siteLogins.ownerUserId, ownerUserId),
            eq(siteLogins.origin, origin),
          ),
        );
      return rows.map(recordOf);
    },
    async add(input) {
      const origin = originOf(input.origin);
      const username = input.username.trim();
      if (!username)
        throw new SignInRefusedError(
          "A username is required for a site login.",
        );
      const encryptedPassword = await encryptSecret(
        encryptionKey,
        input.password,
      );
      // Upsert on (owner, origin, username): adding the same site and user again replaces the
      // password rather than leaving two rows that disagree.
      const [row] = await database
        .insert(siteLogins)
        .values({
          id: randomUUID(),
          ownerUserId: input.ownerUserId,
          origin,
          username,
          encryptedPassword,
          meta: input.meta ?? {},
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            siteLogins.ownerUserId,
            siteLogins.origin,
            siteLogins.username,
          ],
          set: { encryptedPassword, updatedAt: new Date() },
        })
        .returning();
      if (!row) throw new Error("The site login could not be saved.");
      return viewOf(row);
    },
    async remove(ownerUserId, id) {
      const rows = await database
        .delete(siteLogins)
        .where(
          and(eq(siteLogins.ownerUserId, ownerUserId), eq(siteLogins.id, id)),
        )
        .returning({ id: siteLogins.id });
      return rows.length > 0;
    },
    async touch(ownerUserId, id) {
      await database
        .update(siteLogins)
        .set({ lastUsedAt: new Date(), updatedAt: new Date() })
        .where(
          and(eq(siteLogins.ownerUserId, ownerUserId), eq(siteLogins.id, id)),
        );
    },
  };
}

/**
 * Decrypt one login for the fill path. Returns null when the ciphertext cannot be opened (a rotated
 * key), never the ciphertext and never an error that could quote it.
 */
export async function passwordForLogin(
  encryptionKey: string,
  login: SiteLoginRecord,
): Promise<string | null> {
  try {
    return await decryptSecret(encryptionKey, login.encryptedPassword);
  } catch {
    return null;
  }
}
