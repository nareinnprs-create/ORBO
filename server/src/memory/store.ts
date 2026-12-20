import { createHash, randomUUID } from "node:crypto";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type { Database } from "../db/client";
import { users } from "../db/schema/core";
import { memorySources, personalMemories } from "../db/schema/memory";
import {
  type FormedMemoryInput,
  formedMemorySchema,
  type ImportedMemory,
  MemoryNotFoundError,
  type MemoryPrefs,
  MemoryRefusedError,
  type MinedMemoryInput,
  parseMemoryInput,
  parseMemoryPatch,
  parseMemoryPrefs,
  parseMemorySourceInput,
  type RetentionDays,
} from "./types";

/**
 * A memory the person may still be given: on, not forgotten, and inside the retention window.
 *
 * The window is a predicate rather than a delete, so changing it takes effect on the next read and
 * the sweep below only reclaims what it already hides.
 */
function liveMemory(now: Date) {
  return and(
    isNull(personalMemories.deletedAt),
    sql`(${personalMemories.expiresAt} is null or ${personalMemories.expiresAt} > ${now})`,
  );
}

/**
 * Near-duplicate folding for the write path. Case, punctuation and run-together whitespace carry
 * no meaning, so "I prefer morning meetings." and "i  prefer MORNING meetings!" share a digest
 * and the second write dedupes against the first instead of storing twice.
 */
export function normalizeMemoryContent(content: string): string {
  return content
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}
export function digestMemoryContent(content: string): string {
  return createHash("sha256")
    .update(normalizeMemoryContent(content))
    .digest("hex");
}

/** A stored retention value as one of the offered choices, or null (keep forever). */
function toRetentionDays(value: unknown): RetentionDays | null {
  return value === 30 || value === 90 || value === 180 || value === 365
    ? value
    : null;
}

export function createMemoryStore(database: Database) {
  const readPrefs = async (ownerUserId: string): Promise<MemoryPrefs> => {
    const [row] = await database
      .select({ preferences: users.preferences })
      .from(users)
      .where(eq(users.id, ownerUserId))
      .limit(1);
    const stored = row?.preferences?.memory;
    return {
      learningEnabled: stored?.learningEnabled ?? true,
      retentionDays: toRetentionDays(stored?.retentionDays),
    };
  };
  const expiryFor = (prefs: MemoryPrefs, at: Date) =>
    prefs.retentionDays === null
      ? null
      : new Date(at.getTime() + prefs.retentionDays * 24 * 60 * 60 * 1_000);

  const getSource = async (ownerUserId: string, id: string) => {
    const [row] = await database
      .select()
      .from(memorySources)
      .where(
        and(
          eq(memorySources.id, id),
          eq(memorySources.ownerUserId, ownerUserId),
        ),
      );
    if (!row) throw new MemoryNotFoundError();
    return row;
  };
  return {
    readPrefs,
    async list(ownerUserId: string) {
      return database
        .select()
        .from(personalMemories)
        .where(
          and(
            eq(personalMemories.ownerUserId, ownerUserId),
            liveMemory(new Date()),
          ),
        )
        .orderBy(desc(personalMemories.updatedAt))
        .limit(500);
    },
    /** Change the person's memory preferences, and re-date their rows to match the new window. */
    async setPrefs(ownerUserId: string, input: unknown) {
      const patch = parseMemoryPrefs(input);
      const current = await readPrefs(ownerUserId);
      const next: MemoryPrefs = {
        learningEnabled: patch.learningEnabled ?? current.learningEnabled,
        retentionDays:
          "retentionDays" in patch
            ? (patch.retentionDays ?? null)
            : current.retentionDays,
      };
      const [user] = await database
        .update(users)
        .set({
          // Merge in Postgres, as user preferences do, so a concurrent change to another key stays.
          preferences: sql`jsonb_set(coalesce(${users.preferences}, '{}'::jsonb), '{memory}', coalesce(${users.preferences}->'memory', '{}'::jsonb) || ${JSON.stringify(next)}::jsonb)`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, ownerUserId))
        .returning({ preferences: users.preferences });
      if (!user) throw new Error("Memory preferences could not be saved.");
      if ("retentionDays" in patch) {
        await database
          .update(personalMemories)
          .set({
            expiresAt:
              next.retentionDays === null
                ? null
                : sql`${personalMemories.updatedAt} + make_interval(days => ${next.retentionDays})`,
          })
          .where(
            and(
              eq(personalMemories.ownerUserId, ownerUserId),
              isNull(personalMemories.deletedAt),
            ),
          );
      }
      return {
        learningEnabled: user.preferences?.memory?.learningEnabled ?? true,
        retentionDays: toRetentionDays(user.preferences?.memory?.retentionDays),
      } satisfies MemoryPrefs;
    },
    /** Reclaim rows past their retention window. Returns how many were purged. */
    async purgeExpired(now = new Date()) {
      const rows = await database
        .delete(personalMemories)
        .where(
          and(
            isNotNull(personalMemories.expiresAt),
            lte(personalMemories.expiresAt, now),
          ),
        )
        .returning({ id: personalMemories.id });
      return rows.length;
    },
    async create(ownerUserId: string, input: unknown) {
      const parsed = parseMemoryInput(input);
      const digest = digestMemoryContent(parsed.content);
      // Near-duplicates land on one row, deleted rows included: the tombstone `remove` leaves is
      // matched by digest, so re-adding a forgotten fact restores it instead of storing twice.
      const candidates = await database
        .select()
        .from(personalMemories)
        .where(
          and(
            eq(personalMemories.ownerUserId, ownerUserId),
            eq(personalMemories.importDigest, digest),
          ),
        )
        .orderBy(desc(personalMemories.updatedAt))
        .limit(5);
      const live = candidates.find((row) => row.deletedAt === null);
      if (live) return live;
      const tombstone = candidates[0];
      if (tombstone) {
        const restoredPrefs = await readPrefs(ownerUserId);
        const [restored] = await database
          .update(personalMemories)
          .set({
            content: parsed.content,
            provenance: parsed.provenance,
            enabled: true,
            reviewState: "confirmed",
            deletedAt: null,
            updatedAt: new Date(),
            expiresAt: expiryFor(restoredPrefs, new Date()),
          })
          .where(
            and(
              eq(personalMemories.id, tombstone.id),
              eq(personalMemories.ownerUserId, ownerUserId),
            ),
          )
          .returning();
        if (!restored) throw new Error("Memory restore returned no row.");
        return restored;
      }
      const now = new Date();
      const prefs = await readPrefs(ownerUserId);
      const [row] = await database
        .insert(personalMemories)
        .values({
          id: randomUUID(),
          ownerUserId,
          ...parsed,
          reviewState: "confirmed",
          importDigest: digest,
          ...(expiryFor(prefs, now)
            ? { expiresAt: expiryFor(prefs, now) }
            : {}),
        })
        .returning();
      if (!row) throw new Error("Memory insert returned no row.");
      return row;
    },
    /**
     * A memory a Bot formed from something it observed, awaiting the person's review.
     *
     * Deduplicated on near-duplicate content, deleted rows included: a memory the person forgot
     * stays forgotten even when the Bot reads the same record again tomorrow. A re-observed
     * tombstone is reported, never restored; only the person re-adding the fact (`create`)
     * restores it.
     */
    async formMemory(ownerUserId: string, input: FormedMemoryInput) {
      const parsed = formedMemorySchema.safeParse({
        content: input.content,
        sourceApp: input.sourceApp,
        ...(input.sourceLink ? { sourceLink: input.sourceLink } : {}),
        ...(input.observedAt ? { observedAt: input.observedAt } : {}),
      });
      if (!parsed.success)
        throw new MemoryRefusedError(
          parsed.error.issues[0]?.message ?? "Invalid memory.",
        );
      const prefs = await readPrefs(ownerUserId);
      if (prefs.learningEnabled === false)
        throw new MemoryRefusedError(
          "Memory learning is turned off in your memory settings.",
        );
      const digest = digestMemoryContent(parsed.data.content);
      const [existing] = await database
        .select({
          id: personalMemories.id,
          deletedAt: personalMemories.deletedAt,
        })
        .from(personalMemories)
        .where(
          and(
            eq(personalMemories.ownerUserId, ownerUserId),
            eq(personalMemories.formedBy, "bot"),
            eq(personalMemories.importDigest, digest),
          ),
        )
        .limit(1);
      if (existing)
        return {
          id: existing.id,
          duplicate: true,
          forgotten: !!existing.deletedAt,
        };
      const observedAt = parsed.data.observedAt ?? new Date();
      const [row] = await database
        .insert(personalMemories)
        .values({
          id: randomUUID(),
          ownerUserId,
          content: parsed.data.content,
          provenance:
            `${parsed.data.sourceApp}${parsed.data.sourceLink ? ` (${parsed.data.sourceLink})` : ""}, observed ${observedAt.toISOString()}`.slice(
              0,
              500,
            ),
          reviewState: "unreviewed",
          formedBy: "bot",
          formedByAgentId: input.agentId,
          sourceApp: parsed.data.sourceApp,
          sourceRef: input.sourceRef ?? null,
          sourceLink: parsed.data.sourceLink ?? null,
          observedAt,
          importDigest: digest,
          ...(expiryFor(prefs, observedAt)
            ? { expiresAt: expiryFor(prefs, observedAt) }
            : {}),
        })
        .onConflictDoNothing({
          target: [personalMemories.ownerUserId, personalMemories.importDigest],
          where: sql`${personalMemories.formedBy} = 'bot'`,
        })
        .returning({ id: personalMemories.id });
      if (row) return { id: row.id, duplicate: false, forgotten: false };
      // Formed by a concurrent run between the check above and this insert.
      const [raced] = await database
        .select({
          id: personalMemories.id,
          deletedAt: personalMemories.deletedAt,
        })
        .from(personalMemories)
        .where(
          and(
            eq(personalMemories.ownerUserId, ownerUserId),
            eq(personalMemories.formedBy, "bot"),
            eq(personalMemories.importDigest, digest),
          ),
        )
        .limit(1);
      if (!raced) throw new Error("Memory insert returned no row.");
      return { id: raced.id, duplicate: true, forgotten: !!raced.deletedAt };
    },
    /**
     * A fact mining derived from a conversation, with how many separate corrections backed it.
     *
     * One row per person and content. A second sighting of the same fact raises its evidence count
     * and its ranking rather than storing a copy; a forgotten row is never restored by mining, only
     * reported. Learning turned off refuses the write, the same as a Bot-observed memory.
     */
    async mineMemory(ownerUserId: string, input: MinedMemoryInput) {
      const parsed = formedMemorySchema.safeParse({
        content: input.content,
        sourceApp: input.sourceApp,
        ...(input.observedAt ? { observedAt: input.observedAt } : {}),
      });
      if (!parsed.success)
        throw new MemoryRefusedError(
          parsed.error.issues[0]?.message ?? "Invalid memory.",
        );
      const prefs = await readPrefs(ownerUserId);
      if (prefs.learningEnabled === false)
        throw new MemoryRefusedError(
          "Memory learning is turned off in your memory settings.",
        );
      const evidence = Math.max(1, Math.min(99, input.evidenceCount ?? 1));
      const digest = digestMemoryContent(parsed.data.content);
      const observedAt = parsed.data.observedAt ?? new Date();
      const [existing] = await database
        .select({
          id: personalMemories.id,
          deletedAt: personalMemories.deletedAt,
          evidenceCount: personalMemories.evidenceCount,
          reviewState: personalMemories.reviewState,
          enabled: personalMemories.enabled,
        })
        .from(personalMemories)
        .where(
          and(
            eq(personalMemories.ownerUserId, ownerUserId),
            eq(personalMemories.formedBy, "mining"),
            eq(personalMemories.importDigest, digest),
          ),
        )
        .limit(1);
      if (existing) {
        if (existing.deletedAt)
          return { id: existing.id, duplicate: true, forgotten: true };
        // Only the evidence grows on a repeat: the person's edit, their switch and their review
        // state are theirs, and a later conversation agreeing with them does not undo any of it.
        const [bumped] = await database
          .update(personalMemories)
          .set({
            evidenceCount: sql`greatest(coalesce(${personalMemories.evidenceCount}, 1), ${evidence})`,
            lastReinforcedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(personalMemories.id, existing.id),
              eq(personalMemories.ownerUserId, ownerUserId),
              isNull(personalMemories.deletedAt),
            ),
          )
          .returning({ id: personalMemories.id });
        return {
          id: bumped?.id ?? existing.id,
          duplicate: true,
          forgotten: false,
        };
      }
      const [row] = await database
        .insert(personalMemories)
        .values({
          id: randomUUID(),
          ownerUserId,
          content: parsed.data.content,
          provenance:
            `${parsed.data.sourceApp}, learned from conversation ${observedAt.toISOString()}`.slice(
              0,
              500,
            ),
          reviewState: "unreviewed",
          formedBy: "mining",
          formedByAgentId: input.agentId,
          evidenceCount: evidence,
          lastReinforcedAt: observedAt,
          sourceApp: parsed.data.sourceApp,
          observedAt,
          importDigest: digest,
          ...(expiryFor(prefs, observedAt)
            ? { expiresAt: expiryFor(prefs, observedAt) }
            : {}),
        })
        .onConflictDoNothing({
          target: [personalMemories.ownerUserId, personalMemories.importDigest],
          where: sql`${personalMemories.formedBy} = 'mining'`,
        })
        .returning({ id: personalMemories.id });
      if (row) return { id: row.id, duplicate: false, forgotten: false };
      const [raced] = await database
        .select({
          id: personalMemories.id,
          deletedAt: personalMemories.deletedAt,
        })
        .from(personalMemories)
        .where(
          and(
            eq(personalMemories.ownerUserId, ownerUserId),
            eq(personalMemories.formedBy, "mining"),
            eq(personalMemories.importDigest, digest),
          ),
        )
        .limit(1);
      if (!raced) throw new Error("Memory insert returned no row.");
      return { id: raced.id, duplicate: true, forgotten: !!raced.deletedAt };
    },
    async update(ownerUserId: string, id: string, input: unknown) {
      const patch = parseMemoryPatch(input);
      const [row] = await database
        .update(personalMemories)
        .set({
          ...patch,
          ...(patch.content ? { reviewState: "edited" as const } : {}),
          // A re-enabled row gets a fresh window: a pause must not expire the moment it is lifted.
          ...(patch.enabled === true
            ? {
                expiresAt: sql`case when ${personalMemories.expiresAt} is null then null else now() + (${personalMemories.expiresAt} - ${personalMemories.updatedAt}) end`,
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(personalMemories.id, id),
            eq(personalMemories.ownerUserId, ownerUserId),
            isNull(personalMemories.deletedAt),
          ),
        )
        .returning();
      if (!row) throw new MemoryNotFoundError();
      return row;
    },
    async remove(ownerUserId: string, id: string) {
      // Imported tombstones prevent the next sync from resurrecting a fact the person deleted.
      const [row] = await database
        .update(personalMemories)
        .set({
          deletedAt: new Date(),
          enabled: false,
          content: "",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(personalMemories.id, id),
            eq(personalMemories.ownerUserId, ownerUserId),
            isNull(personalMemories.deletedAt),
          ),
        )
        .returning({ id: personalMemories.id });
      if (!row) throw new MemoryNotFoundError();
    },
    async sources(ownerUserId: string) {
      return database
        .select()
        .from(memorySources)
        .where(eq(memorySources.ownerUserId, ownerUserId))
        .orderBy(desc(memorySources.createdAt));
    },
    getSource,
    async createSource(ownerUserId: string, input: unknown) {
      const [row] = await database
        .insert(memorySources)
        .values({
          id: randomUUID(),
          ownerUserId,
          ...parseMemorySourceInput(input),
        })
        .returning();
      if (!row) throw new Error("Memory source insert returned no row.");
      return row;
    },
    async setSourceEnabled(ownerUserId: string, id: string, enabled: boolean) {
      const [row] = await database
        .update(memorySources)
        .set({ enabled, nextSyncAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(memorySources.id, id),
            eq(memorySources.ownerUserId, ownerUserId),
          ),
        )
        .returning();
      if (!row) throw new MemoryNotFoundError();
      return row;
    },
    async removeSource(ownerUserId: string, id: string) {
      const [row] = await database
        .delete(memorySources)
        .where(
          and(
            eq(memorySources.id, id),
            eq(memorySources.ownerUserId, ownerUserId),
          ),
        )
        .returning({ id: memorySources.id });
      if (!row) throw new MemoryNotFoundError();
    },
    async dueSources(limit = 5) {
      return database
        .select()
        .from(memorySources)
        .where(
          and(
            eq(memorySources.enabled, true),
            lte(memorySources.nextSyncAt, new Date()),
          ),
        )
        .limit(Math.min(limit, 10));
    },
    async claimSync(ownerUserId: string, id: string) {
      const now = new Date();
      const [row] = await database
        .update(memorySources)
        .set({
          syncStatus: "running",
          nextSyncAt: new Date(now.getTime() + 120_000),
          updatedAt: now,
        })
        .where(
          and(
            eq(memorySources.id, id),
            eq(memorySources.ownerUserId, ownerUserId),
            eq(memorySources.enabled, true),
            or(
              sql`${memorySources.syncStatus} <> 'running'`,
              lte(memorySources.nextSyncAt, now),
            ),
          ),
        )
        .returning();
      return row ?? null;
    },
    async failSync(ownerUserId: string, id: string, error: string) {
      await database
        .update(memorySources)
        .set({
          syncStatus: "error",
          syncError: error.slice(0, 500),
          nextSyncAt: new Date(Date.now() + 900_000),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(memorySources.id, id),
            eq(memorySources.ownerUserId, ownerUserId),
          ),
        );
    },
    async completeSync(
      ownerUserId: string,
      sourceId: string,
      records: ImportedMemory[],
    ) {
      await database.transaction(async (transaction) => {
        const [source] = await transaction
          .select()
          .from(memorySources)
          .where(
            and(
              eq(memorySources.id, sourceId),
              eq(memorySources.ownerUserId, ownerUserId),
              eq(memorySources.enabled, true),
            ),
          )
          .for("update");
        if (!source) throw new MemoryNotFoundError();
        // Tombstones survive sync: a fact the person deleted stays forgotten even when the vendor
        // re-issues it under a new external id. Suppression is scoped to this source and to
        // manually deleted facts: a tombstone one connector left must not silently blank another
        // source's imports of the same text. Both digests are checked because imported rows carry
        // the connector's raw digest while manual tombstones carry the folded one.
        const tombstoned = await transaction
          .select({ digest: personalMemories.importDigest })
          .from(personalMemories)
          .where(
            and(
              eq(personalMemories.ownerUserId, ownerUserId),
              or(
                isNull(personalMemories.sourceId),
                eq(personalMemories.sourceId, sourceId),
              ),
              isNotNull(personalMemories.deletedAt),
              isNotNull(personalMemories.importDigest),
            ),
          );
        const suppressed = new Set(
          tombstoned
            .map((row) => row.digest)
            .filter((digest): digest is string => digest !== null),
        );
        // Rows the person already has outside this source, so a sync does not store the same fact
        // twice under two ids; a sync that already holds the row keeps its own update path.
        const existing = await transaction
          .select({
            digest: personalMemories.importDigest,
            content: personalMemories.content,
            sourceId: personalMemories.sourceId,
            externalId: personalMemories.externalId,
          })
          .from(personalMemories)
          .where(
            and(
              eq(personalMemories.ownerUserId, ownerUserId),
              isNull(personalMemories.deletedAt),
            ),
          );
        const incomingContent = new Set(
          records.map((record) => digestMemoryContent(record.content)),
        );
        const incomingExternal = new Set(
          records.map((record) => record.externalId),
        );
        // A row is "elsewhere" only when its fact is NOT one of the records this sync is about to
        // write: a re-sync of a changed source must update its own row, not skip it as a duplicate.
        // Rows from another source suppress a fact the person already has. Rows from this same
        // source are the update path's own when the sync rewrites the same external id (content
        // changed in place) or the same content; an old row whose external id is gone from this
        // sync is a duplicate only if its content matches an incoming fact.
        const elsewhere = new Set(
          existing
            .filter((row) => {
              if (row.sourceId !== sourceId) return true;
              if (
                row.externalId !== null &&
                incomingExternal.has(row.externalId)
              ) {
                return false;
              }
              return !incomingContent.has(digestMemoryContent(row.content));
            })
            .flatMap((row) => [
              ...(row.digest ? [row.digest] : []),
              digestMemoryContent(row.content),
            ]),
        );
        const [owner] = await transaction
          .select({ preferences: users.preferences })
          .from(users)
          .where(eq(users.id, ownerUserId))
          .limit(1);
        const prefs: MemoryPrefs = {
          learningEnabled: owner?.preferences?.memory?.learningEnabled ?? true,
          retentionDays: toRetentionDays(
            owner?.preferences?.memory?.retentionDays,
          ),
        };
        for (const record of records) {
          const folded = digestMemoryContent(record.content);
          if (
            suppressed.has(record.digest) ||
            suppressed.has(folded) ||
            elsewhere.has(record.digest) ||
            elsewhere.has(folded)
          )
            continue;
          const observedAt = new Date();
          const expiresAt = expiryFor(prefs, observedAt);
          await transaction
            .insert(personalMemories)
            .values({
              id: randomUUID(),
              ownerUserId,
              sourceId,
              externalId: record.externalId,
              importDigest: record.digest,
              content: record.content,
              provenance: `${source.title}: ${record.provenance}`,
              formedBy: "import",
              sourceApp: source.title,
              sourceRef: source.toolRef,
              observedAt,
              ...(expiresAt ? { expiresAt } : {}),
            })
            .onConflictDoUpdate({
              target: [personalMemories.sourceId, personalMemories.externalId],
              set: {
                content: sql`CASE WHEN ${personalMemories.reviewState} = 'edited' OR ${personalMemories.deletedAt} IS NOT NULL THEN ${personalMemories.content} ELSE ${record.content} END`,
                provenance: `${source.title}: ${record.provenance}`,
                importDigest: record.digest,
                updatedAt: new Date(),
              },
              // Edited and deleted rows are frozen, digest included, so a later sync can neither
              // rewrite the person's words nor erode the tombstone that blocks re-import.
              setWhere: sql`${personalMemories.importDigest} IS DISTINCT FROM ${record.digest} AND ${personalMemories.deletedAt} IS NULL AND ${personalMemories.reviewState} <> 'edited'`,
            });
        }
        await transaction
          .update(memorySources)
          .set({
            syncStatus: "succeeded",
            syncError: null,
            lastSyncAt: new Date(),
            nextSyncAt: new Date(Date.now() + 900_000),
            updatedAt: new Date(),
          })
          .where(eq(memorySources.id, sourceId));
      });
    },
    async retrieve(
      ownerUserId: string,
      eligibleSourceIds: string[],
      search = "",
      /**
       * The Bot asking and the app servers it currently holds. Bot-formed memories are returned
       * only to the Bot that formed them, and only while it still holds their source app; without
       * this argument none are returned.
       */
      formed?: { botId: string; heldServerIds: ReadonlySet<string> },
    ) {
      /*
       * Every filter in the query, not after it. Taking the person's newest rows across all their
       * Bots and filtering here meant a person with busy sources on other Bots lost this Bot's older
       * memories altogether, and a search could never reach them.
       */
      const held = [...(formed?.heldServerIds ?? [])];
      const term = search.trim();
      const formedByThisBot = formed
        ? and(
            eq(personalMemories.formedBy, "bot"),
            eq(personalMemories.formedByAgentId, formed.botId),
            or(
              isNull(personalMemories.sourceRef),
              held.length > 0
                ? inArray(
                    sql<string>`split_part(${personalMemories.sourceRef}, '/', 1)`,
                    held,
                  )
                : sql`false`,
            ),
          )
        : undefined;
      // Mined facts are the person's own standing intent: every Bot reads them, like a fact the
      // person typed. A Bot-observed fact stays with the Bot that observed it.
      const personOrSource = and(
        sql`${personalMemories.formedBy} <> 'bot'`,
        or(
          isNull(personalMemories.sourceId),
          eligibleSourceIds.length > 0
            ? inArray(personalMemories.sourceId, eligibleSourceIds)
            : sql`false`,
        ),
      );
      return (
        database
          .select()
          .from(personalMemories)
          .where(
            and(
              eq(personalMemories.ownerUserId, ownerUserId),
              eq(personalMemories.enabled, true),
              liveMemory(new Date()),
              formedByThisBot
                ? or(formedByThisBot, personOrSource)
                : personOrSource,
              term
                ? sql`strpos(lower(${personalMemories.content}), lower(${term})) > 0`
                : undefined,
            ),
          )
          // Repeated corrections rank first: two or more separate corrections outrank a one-off
          // fact, and among equals the most recently reinforced or changed wins.
          .orderBy(
            desc(sql`(coalesce(${personalMemories.evidenceCount}, 1) >= 2)`),
            desc(sql`coalesce(${personalMemories.evidenceCount}, 1)`),
            desc(
              sql`coalesce(${personalMemories.lastReinforcedAt}, ${personalMemories.updatedAt})`,
            ),
          )
          .limit(40)
      );
    },
  };
}
export type MemoryStore = ReturnType<typeof createMemoryStore>;
