import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, like } from "drizzle-orm";
import { importThreads } from "../src/channels/thread-import";
import { createDatabase } from "../src/db/client";
import { agents, notifications, threads, users } from "../src/db/schema";
import { tasks } from "../src/db/schema/work";
import { importNotifications } from "../src/notifications/import";
import { createTaskLedger } from "../src/work/tasks";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * TD-07 + TD-08 over their rows: imported legacy conversations satisfy every `threads`
 * FK and land with `source='legacy'`; imported legacy notifications satisfy the new
 * `notifications.task_id` FK to `tasks` when mapped, and `set null` when the task goes.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const DB_TIMEOUT = 30_000;

const SUITE = "legacy-import-test";
const USER_ID = `user_${SUITE}`;
const AGENT_ID = `agent_${SUITE}`;
const NOTIFICATION_PREFIX = "legacy-legacy-import-test";

beforeAll(async () => {
  await database
    .delete(notifications)
    .where(like(notifications.id, `${NOTIFICATION_PREFIX}%`));
  await database
    .delete(threads)
    .where(like(threads.threadId, `legacy-opendots-${SUITE}%`));
  await database
    .delete(threads)
    .where(like(threads.threadId, `legacy-openmuse-${SUITE}%`));
  await database
    .delete(tasks)
    .where(like(tasks.key, `legacy-import:${SUITE}%`));
  await database.delete(users).where(like(users.id, `${USER_ID}%`));
  await database.delete(agents).where(like(agents.id, `${AGENT_ID}%`));
  await database.insert(users).values({
    id: USER_ID,
    email: `${SUITE}@example.test`,
    name: "Legacy Import Test User",
  });
  await database.insert(agents).values({
    id: AGENT_ID,
    name: "Legacy Import Bot",
    type: "built_in",
    configuration: {},
  });
});

afterAll(async () => {
  await database
    .delete(notifications)
    .where(like(notifications.id, `${NOTIFICATION_PREFIX}%`));
  await database
    .delete(threads)
    .where(like(threads.threadId, `legacy-opendots-${SUITE}%`));
  await database
    .delete(threads)
    .where(like(threads.threadId, `legacy-openmuse-${SUITE}%`));
  await database
    .delete(tasks)
    .where(like(tasks.key, `legacy-import:${SUITE}%`));
  await database.delete(users).where(like(users.id, `${USER_ID}%`));
  await database.delete(agents).where(like(agents.id, `${AGENT_ID}%`));
  await database.$client.close();
});

describe("legacy import rows", () => {
  test(
    "imported thread_bindings and conversations land in threads with source='legacy'",
    async () => {
      const result = importThreads({
        threadBindings: [
          {
            id: `${SUITE}-tb`,
            dotId: AGENT_ID,
            ownerId: USER_ID,
            title: "Imported binding",
            learningContainerId: "learn-box",
            createdAt: 1723600000000,
          },
        ],
        conversations: [
          {
            id: `${SUITE}-cv`,
            owner: USER_ID,
            title: "Imported conversation",
          },
        ],
      });

      expect(result.report).toEqual({ imported: 2, skipped: [] });
      const rows = await database
        .insert(threads)
        .values(result.threads)
        .returning();
      expect(rows).toHaveLength(2);
      const binding = rows.find((row) => row.threadId.includes("opendots"))!;
      expect(binding.agentId).toBe(AGENT_ID);
      expect(binding.ownerUserId).toBe(USER_ID);
      expect(binding.channelId).toBeNull();
      expect(binding.learningContainerId).toBe("learn-box");
      expect(binding.source).toBe("opendots");
      const conversation = rows.find((row) =>
        row.threadId.includes("openmuse"),
      )!;
      expect(conversation.source).toBe("legacy");
      expect(conversation.agentId).toBeNull();
    },
    DB_TIMEOUT,
  );

  test(
    "imported notifications carry the mapped task FK and survive task deletion as null",
    async () => {
      const ledger = createTaskLedger(database);
      const { task } = await ledger.offer({
        key: `legacy-import:${SUITE}:task`,
        producer: { kind: "monitor", id: `mon-${SUITE}` },
        scheduledFor: new Date("2026-11-14T09:00:00.000Z"),
      });
      const result = importNotifications(
        [
          {
            id: `${SUITE}-1`,
            owner: USER_ID,
            taskId: "legacy-task-1",
            title: "Watch fired",
            body: "The page changed.",
            read: 1,
            createdAt: 1723600000000,
          },
          {
            id: `${SUITE}-2`,
            owner: USER_ID,
            taskId: "legacy-task-unmapped",
            title: "Task done",
            body: "Finished.",
          },
        ],
        { taskIds: new Map([["legacy-task-1", task.id]]) },
      );
      expect(result.report).toEqual({ imported: 2, skipped: [] });
      const rows = await database
        .insert(notifications)
        .values(result.notifications)
        .returning();
      const mapped = rows.find((row) => row.id.endsWith("-1"))!;
      expect(mapped.taskId).toBe(task.id);
      expect(mapped.read).toBe(true);
      expect(rows.find((row) => row.id.endsWith("-2"))!.taskId).toBeNull();

      // The FK is real: deleting the task nulls the reference rather than orphaning it.
      await database.delete(tasks).where(eq(tasks.id, task.id));
      const [after] = await database
        .select({ taskId: notifications.taskId })
        .from(notifications)
        .where(eq(notifications.id, mapped.id));
      expect(after!.taskId).toBeNull();
    },
    DB_TIMEOUT,
  );
});
