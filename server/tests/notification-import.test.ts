import { describe, expect, test } from "bun:test";
import { importNotifications } from "../src/notifications/import";

const NOW = new Date("2026-11-14T12:00:00.000Z");

describe("notification-import (TD-08)", () => {
  test("maps legacy AgentNotification rows onto notifications, task_id only when mapped", () => {
    const result = importNotifications(
      {
        notifications: [
          {
            id: "n-1",
            owner: "user-1",
            taskId: "legacy-task-1",
            title: "Watch fired",
            body: "The page changed.",
            read: 1,
            createdAt: 1723600000000,
          },
          {
            id: "n-2",
            owner: "user-1",
            taskId: "legacy-task-unknown",
            title: "Task done",
            body: "Finished.",
          },
        ],
      },
      {
        now: NOW,
        taskIds: new Map([["legacy-task-1", "task_unified_1"]]),
      },
    );

    expect(result.report).toEqual({ imported: 2, skipped: [] });
    expect(result.notifications[0]).toEqual({
      id: "legacy-n-1",
      ownerUserId: "user-1",
      taskId: "task_unified_1",
      title: "Watch fired",
      body: "The page changed.",
      read: true,
      createdAt: new Date(1723600000000),
      updatedAt: new Date(1723600000000),
    });
    // Unmapped legacy task id drops to null rather than breaking the task_id FK.
    expect(result.notifications[1]!.taskId).toBeNull();
    expect(result.notifications[1]!.read).toBe(false);
    expect(result.notifications[1]!.createdAt).toEqual(NOW);
  });

  test("accepts an object map for task ids too", () => {
    const result = importNotifications(
      [{ id: "n-3", owner: "u", taskId: "t1", title: "T", body: "B" }],
      { taskIds: { t1: "task_1" }, now: NOW },
    );
    expect(result.notifications[0]!.taskId).toBe("task_1");
  });

  test("skips malformed rows without repairing them", () => {
    const result = importNotifications(
      {
        notifications: [
          { id: "", owner: "u", title: "T", body: "B" },
          { id: "a", owner: "", title: "T", body: "B" },
          { id: "b", owner: "u", title: "", body: "B" },
          { id: "c", owner: "u", title: "T", body: "" },
          { id: "d", owner: "u", title: "T", body: "B", read: "yes" },
          { id: "e", owner: "u", title: "T", body: "B", createdAt: "nope" },
        ],
      },
      { now: NOW },
    );
    expect(result.notifications).toEqual([]);
    expect(result.report.skipped.map((skip) => skip.legacyId)).toEqual([
      "<unknown>",
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
  });

  test("never collides with a monitor dedup key and throws on a malformed envelope", () => {
    const result = importNotifications(
      [{ id: "monitor:rea:1:abc", owner: "u", title: "T", body: "B" }],
      { now: NOW },
    );
    expect(result.notifications[0]!.id).toBe("legacy-monitor:rea:1:abc");
    expect(() => importNotifications({ notifications: 1 } as never)).toThrow(
      /notification-import/,
    );
  });
});
