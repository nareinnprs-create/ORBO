/**
 * Personal context (G15): one profile per person, read by every Bot on every run.
 *
 * The pieces already existed in separate places — the account's name and avatar, the memory page's
 * facts, notifications, connected accounts, saved passwords — and each Bot only saw some of them.
 * This assembles one view and one prompt block so every Bot reads the same person:
 *
 *  - the prompt block carries only what a model may be told: the person's name, the tone they chose,
 *    and how many memories, connected accounts, saved logins and notifications settings exist.
 *    Never a credential, never a password, never a connected account's token.
 *  - the API view carries the same profile for the settings screen, and saved passwords only as a
 *    count and site list (the password store already returns metadata without secrets).
 *
 * Reading the profile is best-effort per piece: one store failing must not stop a run or hide the
 * rest of the profile.
 */
import { eq } from "drizzle-orm";
import type { ProfileTone } from "../../shared/user-preferences";
import type { Database } from "./db/client";
import { users } from "./db/schema";
import type { MemoryStore } from "./memory/store";
import type { NotificationStore } from "./notifications/routes";

export type { ProfileTone };
export const PROFILE_TONES: readonly ProfileTone[] = [
  "concise",
  "friendly",
  "detailed",
  "formal",
];

export type PersonalContext = {
  name: string | null;
  avatarUrl: string | null;
  tone: ProfileTone | null;
  memories: number;
  notifications: number;
  connectedAccounts: number;
  savedPasswords: number;
  /** Sites only (origins), never usernames or secrets. */
  savedSites: string[];
  /** When the desktop last reported its app/window, or null if it never has. */
  workspaceReportedAt: string | null;
};

export type PersonalContextDeps = {
  database: Database;
  memories?: Pick<MemoryStore, "list">;
  /** Counts for the other sections; absent means the deployment has none to report. */
  notifications?: Pick<NotificationStore, "list">;
  connectedAccounts?: (userId: string) => Promise<number>;
  savedPasswords?: (userId: string) => Promise<{ origin: string }[]>;
  /**
   * When this person's last workspace report arrived, so the profile can say whether their
   * desktop is reporting without reading the report itself.
   */
  workspaceReportedAt?: (userId: string) => Promise<Date | null>;
};

const TONE_WORDS: Record<ProfileTone, string> = {
  concise: "Keep answers short and to the point.",
  friendly: "Write in a warm, conversational tone.",
  detailed: "Give thorough answers with context and reasoning.",
  formal: "Write in a formal, professional tone.",
};

async function safe<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

export function createPersonalContext(deps: PersonalContextDeps) {
  async function read(userId: string): Promise<PersonalContext> {
    const [account] = await safe(
      () =>
        deps.database
          .select({
            name: users.name,
            image: users.image,
            preferences: users.preferences,
          })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1),
      [],
    );
    const tone = account?.preferences?.profile?.tone ?? null;
    const [memories, notifications, connectedAccounts, saved] =
      await Promise.all([
        safe(
          async () =>
            deps.memories ? (await deps.memories.list(userId)).length : 0,
          0,
        ),
        safe(
          async () =>
            deps.notifications
              ? (await deps.notifications.list(userId, { limit: 100 }))
                  .notifications.length
              : 0,
          0,
        ),
        safe(
          async () =>
            deps.connectedAccounts ? await deps.connectedAccounts(userId) : 0,
          0,
        ),
        safe(
          async () =>
            deps.savedPasswords ? await deps.savedPasswords(userId) : [],
          [],
        ),
      ]);
    const workspaceReportedAt = await safe(
      async () =>
        deps.workspaceReportedAt
          ? await deps.workspaceReportedAt(userId)
          : null,
      null,
    );
    return {
      name: account?.name?.trim() || null,
      avatarUrl: account?.image?.trim() || null,
      tone: tone && PROFILE_TONES.includes(tone) ? tone : null,
      memories,
      notifications,
      connectedAccounts,
      savedPasswords: saved.length,
      savedSites: [...new Set(saved.map((login) => login.origin))].slice(0, 50),
      workspaceReportedAt: workspaceReportedAt?.toISOString() ?? null,
    };
  }

  /** The prompt block every Bot gets. Empty when there is nothing a model may be told. */
  async function prompt(userId: string): Promise<string> {
    let profile: PersonalContext;
    try {
      profile = await read(userId);
    } catch {
      // Best effort, as above: a profile read never stops a run.
      return "";
    }
    const lines: string[] = [];
    if (profile.name)
      lines.push(`The person you are working with is ${profile.name}.`);
    if (profile.tone)
      lines.push(`How they like to be written to: ${TONE_WORDS[profile.tone]}`);
    if (profile.memories > 0)
      lines.push(
        `They keep ${profile.memories} personal ${profile.memories === 1 ? "memory" : "memories"} you can recall.`,
      );
    if (profile.connectedAccounts > 0)
      lines.push(
        `They have ${profile.connectedAccounts} connected ${profile.connectedAccounts === 1 ? "account" : "accounts"} available through your tools.`,
      );
    if (profile.savedPasswords > 0)
      lines.push(
        `They have saved sign-ins for ${profile.savedPasswords} ${profile.savedPasswords === 1 ? "site" : "sites"} you may offer when a sign-in is needed.`,
      );
    if (lines.length === 0) return "";
    return [
      "Personal context for this person (applies to every Bot they run):",
      ...lines.map((line) => `- ${line}`),
    ].join("\n");
  }

  return { read, prompt };
}
export type PersonalContextReader = ReturnType<typeof createPersonalContext>;
