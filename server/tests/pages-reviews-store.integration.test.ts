import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, like } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import {
  agents,
  pageReviews,
  pages,
  spaces,
  threads,
  users,
} from "../src/db/schema";
import { createReviewAccess } from "../src/pages/review-routes";
import { createPageStore } from "../src/pages/store";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * P1-1 review receipts over their rows: deleting a conversation must not delete the
 * receipt that proves a page was reviewed and saved, and a retried approval after
 * the thread is gone must fold onto the receipt instead of minting a second page.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const DB_TIMEOUT = 30_000;
const SUITE = "page-review-receipt-test";
const USER_ID = `user_${SUITE}`;
const SPACE_ID = `space_${SUITE}`;
const THREAD_ID = `thread_${SUITE}`;
const TOOL_CALL_ID = `call_${SUITE}`;

const store = createPageStore(database);

beforeAll(async () => {
  await database.delete(spaces).where(like(spaces.id, `${SPACE_ID}%`));
  await database.delete(threads).where(like(threads.threadId, `${THREAD_ID}%`));
  await database.delete(users).where(like(users.id, `${USER_ID}%`));
  await database.insert(users).values({
    id: USER_ID,
    email: `${SUITE}@example.test`,
    name: "Page Review Test User",
  });
  await database.insert(agents).values({
    id: `agent_${SUITE}`,
    name: "Page Review Test Bot",
    type: "built_in",
    configuration: {},
  });
  await database.insert(threads).values({
    threadId: THREAD_ID,
    agentId: `agent_${SUITE}`,
    ownerUserId: USER_ID,
    title: "Review conversation",
  });
  await database.insert(spaces).values({
    id: SPACE_ID,
    ownerUserId: USER_ID,
    name: "Review Space",
    description: "",
  });
});

afterAll(async () => {
  await database
    .delete(pageReviews)
    .where(eq(pageReviews.toolCallId, TOOL_CALL_ID));
  await database.delete(spaces).where(like(spaces.id, `${SPACE_ID}%`));
  await database.delete(threads).where(like(threads.threadId, `${THREAD_ID}%`));
  await database.delete(users).where(like(users.id, `${USER_ID}%`));
  await database.delete(agents).where(like(agents.id, `agent_${SUITE}%`));
  await database.$client.close();
});

describe("page review receipts outlive their thread", () => {
  test(
    "deleting the thread keeps the receipt and the page, and a retry folds",
    async () => {
      const saved = await store.createReviewed(
        USER_ID,
        SPACE_ID,
        { title: "Approved draft", content: "Body" },
        THREAD_ID,
        TOOL_CALL_ID,
      );
      expect(saved.sourceThreadId).toBe(THREAD_ID);

      // The conversation goes away; the page and its receipt must stay.
      await database.delete(threads).where(eq(threads.threadId, THREAD_ID));

      const [receipt] = await database
        .select()
        .from(pageReviews)
        .where(eq(pageReviews.toolCallId, TOOL_CALL_ID));
      expect(receipt).toBeDefined();
      expect(receipt?.threadId).toBeNull();
      expect(receipt?.pageId).toBe(saved.id);

      const [page] = await database
        .select()
        .from(pages)
        .where(eq(pages.id, saved.id));
      expect(page?.sourceThreadId).toBeNull();

      // A retried approval for the same tool call returns the same page rather
      // than creating a second one, even though the thread row is gone.
      const retried = await store.createReviewed(
        USER_ID,
        SPACE_ID,
        { title: "Approved draft", content: "Body" },
        THREAD_ID,
        TOOL_CALL_ID,
      );
      expect(retried.id).toBe(saved.id);
      const all = await store.list(USER_ID, SPACE_ID);
      expect(all.filter((p) => p.id === saved.id)).toHaveLength(1);
    },
    DB_TIMEOUT,
  );

  test(
    "a receipt whose thread was deleted answers null on the old thread lookup",
    async () => {
      // reviewReceipt is keyed by the live thread; a null-thread receipt is not
      // addressable from a thread that no longer exists.
      expect(await store.reviewReceipt(THREAD_ID, TOOL_CALL_ID)).toBeNull();
    },
    DB_TIMEOUT,
  );

  test(
    "access check refuses a thread that no longer exists",
    async () => {
      const canAccess = createReviewAccess(database);
      expect(await canAccess(THREAD_ID, SPACE_ID)).toBe(false);
    },
    DB_TIMEOUT,
  );
});
