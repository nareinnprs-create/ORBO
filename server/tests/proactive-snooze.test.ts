import { describe, expect, test } from "bun:test";
import {
  DEFAULT_NUDGE_MAX_PER_VERSION,
  DEFAULT_NUDGE_SNOOZE_HOURS,
  type NudgePolicy,
  nudgePolicyFromEnv,
  nudgeVerdict,
  nudgeVersion,
} from "../src/proactive/nudges";

/**
 * G29 - nudge discipline additions: snooze, per-version push cap, and the policy env knobs.
 * Pure: the store supplies moments and push counts, `nudgeVerdict` decides.
 */

const at = (iso: string) => new Date(iso);
const policy = (overrides: Partial<NudgePolicy> = {}): NudgePolicy => ({
  maxPerDay: 3,
  spacingHours: 48,
  quietStartHour: 22,
  quietEndHour: 8,
  timeZone: "UTC",
  maxPerVersion: DEFAULT_NUDGE_MAX_PER_VERSION,
  snoozeHours: DEFAULT_NUDGE_SNOOZE_HOURS,
  ...overrides,
});

describe("G29 nudge policy env", () => {
  test("per-version and snooze knobs have shipped defaults and are read from env", () => {
    const defaults = nudgePolicyFromEnv({});
    expect(defaults.maxPerVersion).toBe(2);
    expect(defaults.snoozeHours).toBe(24);
    const tuned = nudgePolicyFromEnv({
      ORBO_NUDGE_MAX_PER_VERSION: "3",
      ORBO_NUDGE_SNOOZE_HOURS: "6",
    });
    expect(tuned.maxPerVersion).toBe(3);
    expect(tuned.snoozeHours).toBe(6);
    // Zero is not a legal per-version cap (a suggestion gets at least its first push) nor a legal
    // snooze length; both clamp to 1 rather than disabling pushes entirely.
    expect(
      nudgePolicyFromEnv({ ORBO_NUDGE_MAX_PER_VERSION: "0" }).maxPerVersion,
    ).toBe(1);
    expect(
      nudgePolicyFromEnv({ ORBO_NUDGE_SNOOZE_HOURS: "0" }).snoozeHours,
    ).toBe(1);
  });

  test("version is one plus the snooze count, never below one", () => {
    expect(nudgeVersion(0)).toBe(1);
    expect(nudgeVersion(1)).toBe(2);
    expect(nudgeVersion(-3)).toBe(1);
    expect(nudgeVersion(2.7)).toBe(3);
  });
});

describe("G29 snooze and per-version cap in the verdict", () => {
  test("a snoozed suggestion stays silent until its moment, then is allowed again", () => {
    const snoozed = nudgeVerdict({
      now: at("2026-06-03T12:00:00Z"),
      policy: policy(),
      recentNudges: [],
      suggestion: {
        snoozedUntil: at("2026-06-04T12:00:00Z"),
        pushes: 1,
      },
    });
    expect(snoozed).toEqual({
      allowed: false,
      reason: expect.stringContaining("snoozed until"),
    });
    const after = nudgeVerdict({
      now: at("2026-06-04T12:00:00Z"),
      policy: policy(),
      recentNudges: [],
      suggestion: {
        snoozedUntil: at("2026-06-04T12:00:00Z"),
        pushes: 1,
      },
    });
    expect(after).toEqual({ allowed: true });
  });

  test("a suggestion at its per-version cap is refused however much room the day has", () => {
    const verdict = nudgeVerdict({
      now: at("2026-06-03T12:00:00Z"),
      policy: policy(),
      recentNudges: [],
      suggestion: { snoozedUntil: null, pushes: 2 },
    });
    expect(verdict).toEqual({
      allowed: false,
      reason: expect.stringContaining("per-version cap of 2"),
    });
    // One more snooze raises the policy's per-version cap for that suggestion only when the
    // deployment tuned it; the default 2 means a snooze buys one re-nudge and no more.
    expect(
      nudgeVerdict({
        now: at("2026-06-03T12:00:00Z"),
        policy: policy({ maxPerVersion: 3 }),
        recentNudges: [],
        suggestion: { snoozedUntil: null, pushes: 2 },
      }),
    ).toEqual({ allowed: true });
  });

  test("the suggestion's own bounds are checked before the person's day", () => {
    // Quiet hours would also refuse this moment; the snooze is the more specific reason.
    const verdict = nudgeVerdict({
      now: at("2026-06-03T23:00:00Z"),
      policy: policy(),
      recentNudges: [],
      suggestion: {
        snoozedUntil: at("2026-06-04T12:00:00Z"),
        pushes: 0,
      },
    });
    expect(verdict).toMatchObject({
      reason: expect.stringContaining("snoozed"),
    });
  });

  test("a verdict with no suggestion keeps the old person-level behaviour", () => {
    expect(
      nudgeVerdict({
        now: at("2026-06-03T12:00:00Z"),
        policy: policy(),
        recentNudges: [],
      }),
    ).toEqual({ allowed: true });
  });
});
