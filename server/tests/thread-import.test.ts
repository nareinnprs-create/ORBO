import { describe, expect, test } from "bun:test";
import { importThreads } from "../src/channels/thread-import";

const NOW = new Date("2026-11-14T12:00:00.000Z");

describe("thread-import (TD-07)", () => {
  test("maps thread_bindings and conversations onto threads rows with source", () => {
    const result = importThreads(
      {
        threadBindings: [
          {
            id: "tb-1",
            dotId: "dot-1",
            ownerId: "user-1",
            title: "Weekly review",
            learningContainerId: "learn-box",
            createdAt: 1723600000000,
          },
        ],
        conversations: [
          {
            id: "cv-1",
            owner: "user-1",
            title: "Trip planning",
            threadId: "legacy-thread-9",
            createdAt: "2026-01-02T03:04:05.000Z",
          },
        ],
      },
      { now: NOW },
    );

    expect(result.report).toEqual({ imported: 2, skipped: [] });
    const [binding, conversation] = result.threads;
    expect(binding).toEqual({
      threadId: "legacy-opendots-tb-1",
      channelId: null,
      agentId: "dot-1",
      ownerUserId: "user-1",
      title: "Weekly review",
      learningContainerId: "learn-box",
      source: "opendots",
      createdAt: new Date(1723600000000),
      updatedAt: new Date(1723600000000),
    });
    // OpenMuse conversations: owner string → owner_user_id, source 'legacy', no channel.
    expect(conversation).toEqual({
      threadId: "legacy-openmuse-cv-1",
      channelId: null,
      agentId: null,
      ownerUserId: "user-1",
      title: "Trip planning",
      learningContainerId: null,
      source: "legacy",
      createdAt: new Date("2026-01-02T03:04:05.000Z"),
      updatedAt: new Date("2026-01-02T03:04:05.000Z"),
    });
  });

  test("falls back to a default title and the injected clock", () => {
    const result = importThreads(
      { conversations: [{ id: "c-1", owner: "u-1" }] },
      { now: NOW },
    );
    expect(result.threads[0]!.title).toBe("Imported conversation");
    expect(result.threads[0]!.createdAt).toEqual(NOW);
  });

  test("skips malformed rows without truncating or repairing them", () => {
    const result = importThreads(
      {
        threadBindings: [
          { id: "", dotId: "d", ownerId: "u" },
          { id: "b-2", dotId: "", ownerId: "u" },
          { id: "b-3", dotId: "d", ownerId: "" },
          {
            id: "b-4",
            dotId: "d",
            ownerId: "u",
            learningContainerId: "Bad Slug!",
          },
          { id: "b-5", dotId: "d", ownerId: "u", title: "x".repeat(201) },
          { id: "b-6", dotId: "d", ownerId: "u", createdAt: "not-a-date" },
        ],
        conversations: [
          { id: "c-2", owner: "u", agentId: "" },
          { id: "c-3", owner: "u", title: 42 },
        ],
      },
      { now: NOW },
    );
    expect(result.threads).toEqual([]);
    expect(result.report.imported).toBe(0);
    expect(result.report.skipped.map((skip) => skip.legacyId)).toEqual([
      "<unknown>",
      "b-2",
      "b-3",
      "b-4",
      "b-5",
      "b-6",
      "c-2",
      "c-3",
    ]);
  });

  test("dedupes a repeated id inside one export and caps the prefixed id", () => {
    const longId = "z".repeat(260);
    const result = importThreads(
      {
        conversations: [
          { id: "same", owner: "u" },
          { id: "same", owner: "u" },
          { id: longId, owner: "u" },
        ],
      },
      { now: NOW },
    );
    expect(result.report.imported).toBe(2);
    expect(result.threads[0]!.threadId).toBe("legacy-openmuse-same");
    expect(result.threads[1]!.threadId.length).toBe(200);
  });

  test("throws on a malformed envelope", () => {
    expect(() => importThreads({ threadBindings: "nope" } as never)).toThrow(
      /thread-import/,
    );
  });
});
