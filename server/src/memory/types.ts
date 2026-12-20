import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);
export const memoryInputSchema = z
  .object({
    content: text(6000),
    provenance: text(500).default("You"),
    enabled: z.boolean().default(true),
  })
  .strict();
/**
 * A change to a memory, spelled out rather than `memoryInputSchema.partial()`.
 *
 * `.partial()` keeps each field's `.default()`, so every patch parsed as `provenance: "You",
 * enabled: true`: confirming an imported memory rewrote where it came from to "You", and any edit
 * switched a disabled memory back on. Provenance is not here at all. Where a memory came from is
 * recorded when it is made and is not something an edit gets to change.
 */
export const memoryPatchSchema = z
  .object({
    content: text(6000).optional(),
    enabled: z.boolean().optional(),
    reviewState: z.enum(["unreviewed", "confirmed", "edited"]).optional(),
  })
  .strict();
export const memorySourceInputSchema = z
  .object({
    agentId: text(128),
    toolRef: text(256),
    title: text(160),
    args: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
  .refine(
    (input) => JSON.stringify(input.args).length <= 8192,
    "Source settings are too large.",
  );
/** The desktop's context feed: who it is running as, what the person has open, what they told it. */
export const workspaceContextSchema = z
  .object({
    platform: z.enum(["macos", "windows", "linux", "other"]),
    /** The app and window in front of the person, if the desktop can see it. */
    active: z
      .object({
        app: text(120),
        title: text(200).optional(),
      })
      .strict()
      .optional(),
    /** Open apps, most recently used first. */
    apps: z.array(text(120)).max(20).optional(),
    /** Whether the desktop may report the active window at all. */
    observation: z.boolean().optional(),
    /** A free-form state the desktop chooses (project, path, document). Kept small on purpose. */
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine(
    (input) => JSON.stringify(input).length <= 8192,
    "Workspace context is too large.",
  );
export type WorkspaceContextInput = z.infer<typeof workspaceContextSchema>;
/** What the context endpoint answers: the latest report, with when it arrived. */
export type WorkspaceContextView = WorkspaceContextInput & {
  reportedAt: string;
};
/** How many days a memory may live before the retention sweep forgets it. Null keeps forever. */
export const RETENTION_DAY_CHOICES = [30, 90, 180, 365] as const;
export type RetentionDays = (typeof RETENTION_DAY_CHOICES)[number];
const retentionDays = z
  .union([
    z.literal(30),
    z.literal(90),
    z.literal(180),
    z.literal(365),
    z.null(),
  ])
  .optional();
export const memoryPrefsSchema = z
  .object({
    /** Off: mining and Bot-formed memories are refused at the store; person-entered facts still save. */
    learningEnabled: z.boolean().optional(),
    retentionDays,
  })
  .strict();
/** The stored, resolved form: both keys always present. */
export type MemoryPrefs = {
  learningEnabled: boolean;
  retentionDays: RetentionDays | null;
};
export const parseMemoryPrefs = (input: unknown) => {
  const value = parse(memoryPrefsSchema, input);
  if (!Object.keys(value).length)
    throw new MemoryRefusedError("Supply a memory preference to change.");
  return value;
};
export const parseWorkspaceContext = (input: unknown) =>
  parse(workspaceContextSchema, input);
export class MemoryRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryRefusedError";
  }
}
export class MemoryNotFoundError extends Error {
  constructor() {
    super("This memory could not be found.");
    this.name = "MemoryNotFoundError";
  }
}
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new MemoryRefusedError(
      result.error.issues[0]?.message ?? "Invalid memory.",
    );
  return result.data;
}
export const parseMemoryInput = (input: unknown) =>
  parse(memoryInputSchema, input);
export const parseMemoryPatch = (input: unknown) => {
  const value = parse(memoryPatchSchema, input);
  if (!Object.keys(value).length)
    throw new MemoryRefusedError("Supply a change to this memory.");
  return value;
};
export const parseMemorySourceInput = (input: unknown) =>
  parse(memorySourceInputSchema, input);
export type MemoryInput = z.infer<typeof memoryInputSchema>;
export type MemorySourceInput = z.infer<typeof memorySourceInputSchema>;
export type MemoryRecord = MemoryInput & {
  id: string;
  ownerUserId: string;
  sourceId: string | null;
  externalId: string | null;
  importDigest: string | null;
  reviewState: "unreviewed" | "confirmed" | "edited";
  formedBy: "person" | "import" | "bot" | "mining";
  formedByAgentId: string | null;
  evidenceCount: number | null;
  lastReinforcedAt: Date | null;
  expiresAt: Date | null;
  sourceApp: string | null;
  sourceRef: string | null;
  sourceLink: string | null;
  observedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};
export type MemorySource = MemorySourceInput & {
  id: string;
  ownerUserId: string;
  enabled: boolean;
  syncStatus: "idle" | "running" | "succeeded" | "error";
  syncError: string | null;
  lastSyncAt: Date | null;
  nextSyncAt: Date;
  createdAt: Date;
  updatedAt: Date;
};
/** What a Bot says it observed. Provenance is checked by the caller before this reaches the store. */
export const formedMemorySchema = z
  .object({
    content: text(2000),
    sourceApp: text(160),
    sourceLink: z
      .string()
      .trim()
      .max(1000)
      .refine(
        (value) => /^https?:\/\//i.test(value) && URL.canParse(value),
        "Links must be http or https URLs.",
      )
      .optional(),
    observedAt: z.coerce.date().optional(),
  })
  .strict();
export type FormedMemoryInput = z.infer<typeof formedMemorySchema> & {
  agentId: string;
  sourceRef?: string | null;
};
export type MinedMemoryInput = {
  content: string;
  sourceApp: string;
  agentId: string;
  /** How many separate corrections in the transcript backed this fact. 1 is an ordinary fact. */
  evidenceCount?: number;
  observedAt?: Date;
};
export type ImportedMemory = {
  externalId: string;
  content: string;
  provenance: string;
  digest: string;
};
