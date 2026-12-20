import { describe, expect, test } from "bun:test";
import {
  AUTOMATION_FATIGUE_LIMIT,
  AUTOMATION_MODEL_CLASS,
  backoffMinutesFor,
  emptyAutomationHealth,
  MAX_BACKOFF_MINUTES,
  summarizeAutomationHealth,
} from "../src/parity/automation";
import { isIMessageHandle, MAX_IMESSAGE_TEXT } from "../src/parity/imessage";
import {
  isSlackScheduleDue,
  parseSlackScheduleInput,
  SLACK_SCHEDULE_TARGET,
  SlackScheduleError,
  scheduleSlackMessage,
} from "../src/parity/slack-schedule";

/**
 * G30/G31/G36 - pure parts of the scheduled Slack, automation health and iMessage modules.
 * No database, no network: the store and transport seams are exercised by their own tests.
 */

describe("G31 automation health", () => {
  test("routine runs are routed under the automation model class", () => {
    expect(AUTOMATION_MODEL_CLASS).toBe("automation");
    expect(AUTOMATION_FATIGUE_LIMIT).toBe(10);
  });

  test("backoff doubles with each consecutive failure and is capped at an hour", () => {
    expect(backoffMinutesFor(0)).toBe(0);
    expect(backoffMinutesFor(-2)).toBe(0);
    expect(backoffMinutesFor(1)).toBe(1);
    expect(backoffMinutesFor(2)).toBe(2);
    expect(backoffMinutesFor(3)).toBe(4);
    expect(backoffMinutesFor(6)).toBe(32);
    expect(backoffMinutesFor(7)).toBe(MAX_BACKOFF_MINUTES);
    expect(backoffMinutesFor(10)).toBe(MAX_BACKOFF_MINUTES);
    expect(backoffMinutesFor(Number.NaN)).toBe(0);
  });

  test("the fatigue metric summarises routines, failures and the failure rate", () => {
    const rows = [
      {
        consecutiveFailures: 3,
        totalFailures: 5,
        totalSucceeded: 5,
        fatiguedAt: null,
      },
      {
        consecutiveFailures: 0,
        totalFailures: 0,
        totalSucceeded: 4,
        fatiguedAt: null,
      },
      {
        consecutiveFailures: 10,
        totalFailures: 10,
        totalSucceeded: 0,
        fatiguedAt: "2026-06-01T00:00:00.000Z",
      },
    ];
    const metrics = summarizeAutomationHealth(rows);
    expect(metrics).toEqual({
      modelClass: "automation",
      routines: 3,
      failing: 2,
      fatigued: 1,
      consecutiveFailures: 13,
      totalFailures: 15,
      totalSucceeded: 9,
      failureRate: 15 / 24,
    });
    // Nothing has run: a zero rate, not NaN.
    expect(summarizeAutomationHealth([]).failureRate).toBe(0);
  });

  test("a routine that has never run has zeroed health", () => {
    expect(
      emptyAutomationHealth({
        routineId: "r1",
        ownerUserId: "u1",
        agentId: "a1",
      }),
    ).toMatchObject({
      modelClass: "automation",
      consecutiveFailures: 0,
      totalFailures: 0,
      totalSucceeded: 0,
      backoffMinutes: 0,
      fatiguedAt: null,
    });
  });
});

describe("G30 scheduled Slack messages", () => {
  const future = new Date(Date.now() + 3_600_000);

  test("input validation: agent, text, a future time within a year", () => {
    expect(
      parseSlackScheduleInput({
        agentId: "bot-1",
        text: "Standup in 5",
        scheduledFor: future.toISOString(),
      }),
    ).toEqual({
      agentId: "bot-1",
      text: "Standup in 5",
      scheduledFor: future,
    });
    const bad = (input: unknown) =>
      expect(() => parseSlackScheduleInput(input)).toThrow(SlackScheduleError);
    bad(null);
    bad({ agentId: "", text: "x", scheduledFor: future.toISOString() });
    bad({ agentId: "b", text: "  ", scheduledFor: future.toISOString() });
    bad({
      agentId: "b",
      text: "x".repeat(4001),
      scheduledFor: future.toISOString(),
    });
    bad({ agentId: "b", text: "x", scheduledFor: "not a date" });
    bad({
      agentId: "b",
      text: "x",
      scheduledFor: new Date(Date.now() - 3_600_000).toISOString(),
    });
    bad({
      agentId: "b",
      text: "x",
      scheduledFor: new Date(Date.now() + 366 * 86_400_000).toISOString(),
    });
  });

  test("a schedule is due at or after its moment, never before", () => {
    expect(isSlackScheduleDue(future, new Date(future.getTime() - 1))).toBe(
      false,
    );
    expect(isSlackScheduleDue(future, future)).toBe(true);
    expect(isSlackScheduleDue(future, new Date(future.getTime() + 1))).toBe(
      true,
    );
  });

  test("scheduling asks Slack through the sender and surfaces its refusal", async () => {
    const calls: unknown[] = [];
    const ok = await scheduleSlackMessage({
      sender: {
        send: async (post) => {
          calls.push(post);
          return { id: "Q123" };
        },
      },
      text: "hello",
      scheduledFor: future,
    });
    expect(ok).toEqual({ providerId: "Q123" });
    expect(calls).toEqual([{ text: "hello", scheduledFor: future }]);
    await expect(
      scheduleSlackMessage({
        sender: {
          send: async () => {
            throw new Error("no token");
          },
        },
        text: "hello",
        scheduledFor: future,
      }),
    ).rejects.toThrow(SlackScheduleError);
    expect(SLACK_SCHEDULE_TARGET).toBe("slack-scheduled");
  });
});

describe("G36 iMessage surface", () => {
  test("a handle is a phone number or an email address and nothing else", () => {
    expect(isIMessageHandle("+15551234567")).toBe(true);
    expect(isIMessageHandle("555 123 4567")).toBe(true);
    expect(isIMessageHandle("person@icloud.com")).toBe(true);
    expect(isIMessageHandle("not a handle")).toBe(false);
    expect(isIMessageHandle("a@b")).toBe(false);
    expect(isIMessageHandle("")).toBe(false);
    expect(isIMessageHandle("x".repeat(201))).toBe(false);
  });

  test("the text cap is 4000 characters", () => {
    expect(MAX_IMESSAGE_TEXT).toBe(4000);
  });
});
