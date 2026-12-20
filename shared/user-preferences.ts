export type MessageListEmphasis = "agent" | "thread";

/** How much the person's Bots learn on their own, and how long any memory lives. */
export type MemoryPreferences = {
  learningEnabled: boolean;
  /** Days a memory lives before the retention sweep forgets it. Null keeps forever. */
  retentionDays: number | null;
};

/** How the person wants their Bots to write to them. Null leaves the Bot's own role to decide. */
export type ProfileTone = "concise" | "friendly" | "detailed" | "formal";

export type ProfilePreferences = {
  tone: ProfileTone | null;
};

/** Job roles the connector marketplace and onboarding recommend starters for (G23). */
export type JobRole =
  | "engineer"
  | "pm"
  | "designer"
  | "marketer"
  | "data"
  | "researcher"
  | "educator"
  | "operations";

export type UserPreferences = {
  messageListEmphasis: MessageListEmphasis;
  memory: MemoryPreferences;
  profile: ProfilePreferences;
  /** The role picked in onboarding (G23); null until chosen. */
  jobRole?: JobRole | null;
};

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  messageListEmphasis: "thread",
  memory: { learningEnabled: true, retentionDays: null },
  profile: { tone: null },
  // `jobRole` is left undefined until chosen: it is an optional field, and older callers compare
  // the default against a two-key shape.
};
