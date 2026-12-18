import { describe, expect, test } from "bun:test";
import { importTranscripts } from "../src/channels/transcript-import";

/**
 * Wave 3 module 9 — transcript migration utility.
 *
 * The pure mapper turns a legacy Intelligence transcript export into `threads` rows. The tests
 * pin the mapping decisions that matter when importing real exports: the prefixed id (no
 * collision with live rows), the title fallback chain, owner/agent/channel handling, and that a
 * malformed record is skipped with a reason rather than truncated or repaired.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");

describe("transcript-import", () => {
  test("maps a transcript onto a threads row with source legacy", () => {
    const result = importTranscripts(
      {
        transcripts: [
          {
            threadId: "t-1",
            userId: "user-1",
            agentId: "bot-1",
            channelId: "chan-1",
            title: "Weekly review",
            learningContainerId: "learn-box",
            createdAt: "2026-01-02T03:04:05.000Z",
            updatedAt: "2026-01-03T03:04:05.000Z",
            messages: [
              { id: "m1", role: "user", content: "Hello" },
              { id: "m2", role: "assistant", content: "Hi" },
            ],
          },
        ],
      },
      { now: NOW },
    );
    expect(result.report).toEqual({ imported: 1, messages: 2, skipped: [] });
    expect(result.threads[0]).toEqual({
      threadId: "legacy-transcript-t-1",
      channelId: "chan-1",
      agentId: "bot-1",
      ownerUserId: "user-1",
      title: "Weekly review",
      learningContainerId: "learn-box",
      source: "legacy",
      createdAt: new Date("2026-01-02T03:04:05.000Z"),
      updatedAt: new Date("2026-01-03T03:04:05.000Z"),
    });
  });

  test("takes the title from the first user message, then the default", () => {
    const result = importTranscripts(
      {
        transcripts: [
          {
            threadId: "t-2",
            owner: "user-2",
            messages: [
              { id: "m1", role: "user", content: "  Plan the trip  " },
            ],
          },
          { threadId: "t-3", ownerId: "user-3", messages: [] },
        ],
      },
      { now: NOW },
    );
    expect(result.threads.map((row) => row.title)).toEqual([
      "Plan the trip",
      "Imported conversation",
    ]);
  });

  test("accepts an array envelope and keeps optional fields null when absent", () => {
    const result = importTranscripts([{ threadId: "t-4", userId: "user-4" }], {
      now: NOW,
    });
    expect(result.threads[0]).toMatchObject({
      channelId: null,
      agentId: null,
      learningContainerId: null,
      source: "legacy",
      createdAt: NOW,
      updatedAt: NOW,
    });
  });

  test("skips malformed records with a reason and never repairs them", () => {
    const result = importTranscripts(
      {
        transcripts: [
          { threadId: "", userId: "u" },
          { threadId: "t-5", userId: "" },
          { threadId: "t-6", userId: "u", agentId: "" },
          { threadId: "t-7", userId: "u", channelId: 42 },
          { threadId: "t-8", userId: "u", title: "x".repeat(201) },
          { threadId: "t-9", userId: "u", learningContainerId: "Bad Slug!" },
          { threadId: "t-10", userId: "u", createdAt: "not-a-date" },
          { threadId: "t-11", userId: "u", updatedAt: "nope" },
        ],
      },
      { now: NOW },
    );
    expect(result.threads).toEqual([]);
    expect(result.report.imported).toBe(0);
    expect(result.report.skipped.map((skip) => skip.legacyId)).toEqual([
      "<unknown>",
      "t-5",
      "t-6",
      "t-7",
      "t-8",
      "t-9",
      "t-10",
      "t-11",
    ]);
  });

  test("dedupes a repeated thread id inside one export", () => {
    const result = importTranscripts(
      {
        transcripts: [
          {
            threadId: "dup",
            userId: "u",
            messages: [{ role: "user", content: "a" }],
          },
          {
            threadId: "dup",
            userId: "u",
            messages: [{ role: "user", content: "b" }],
          },
        ],
      },
      { now: NOW },
    );
    expect(result.threads).toHaveLength(1);
    expect(result.report.messages).toBe(1);
  });

  test("throws on a malformed envelope", () => {
    expect(() =>
      importTranscripts({ transcripts: "nope" } as never, { now: NOW }),
    ).toThrow(/transcript-import/);
  });
});
