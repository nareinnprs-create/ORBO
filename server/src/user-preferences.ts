import { eq, sql } from "drizzle-orm";
import {
  DEFAULT_USER_PREFERENCES,
  type UserPreferences,
} from "../../shared/user-preferences";
import type { Database } from "./db/client";
import { users } from "./db/schema";

export type UserPreferencesStore = {
  read: (userId: string) => Promise<UserPreferences>;
  patch: (
    userId: string,
    preferences: Partial<UserPreferences>,
  ) => Promise<UserPreferences>;
};

/** Merge the stored partial over the defaults, one level down for the nested groups. */
function mergePreferences(
  stored: Partial<UserPreferences> | null | undefined,
): UserPreferences {
  return {
    ...DEFAULT_USER_PREFERENCES,
    ...stored,
    memory: { ...DEFAULT_USER_PREFERENCES.memory, ...stored?.memory },
    profile: { ...DEFAULT_USER_PREFERENCES.profile, ...stored?.profile },
  };
}

export function createUserPreferencesStore(
  database: Database,
): UserPreferencesStore {
  return {
    async read(userId) {
      const [user] = await database
        .select({ preferences: users.preferences })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!user) throw new Error("User preferences could not be found.");
      return mergePreferences(user.preferences);
    },
    async patch(userId, preferences) {
      const [user] = await database
        .update(users)
        .set({
          // Merge in Postgres so simultaneous updates to different preferences are preserved;
          // nested groups merge one level down so changing a tone keeps the memory settings.
          // Bound as a text parameter cast to jsonb (drizzle's sql`` interpolation on a plain
          // object would expand it into a tuple of placeholders).
          preferences: sql`coalesce(${users.preferences}, '{}'::jsonb) || ${JSON.stringify(preferences)}::text::jsonb`,

          updatedAt: new Date(),
        })
        .where(eq(users.id, userId))
        .returning({ preferences: users.preferences });
      if (!user) throw new Error("User preferences could not be saved.");
      return mergePreferences(user.preferences);
    },
  };
}
