import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LOCK_TTL_SECONDS,
  holdRunLock,
  lockHeartbeatIntervalMs,
} from "../src/copilot-layer/run-lock";

/**
 * Wave 3 module 1 — run-lock.
 *
 * The heartbeat is the half of the lock lifecycle a caller cannot see: a renew that fails means
 * somebody else is in the thread and the run must stop writing into it, and a release must happen
 * exactly once on every exit path. These tests drive it with short intervals and fake renew/release
 * calls, the same way the routine turn's own suite does.
 */

const identity = { threadId: "thread_1", runId: "run_1" };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("lockHeartbeatIntervalMs", () => {
  test("schedules inside the TTL, never under a second", () => {
    expect(lockHeartbeatIntervalMs(20)).toBe(15_000);
    expect(lockHeartbeatIntervalMs(120)).toBe(90_000);
    expect(lockHeartbeatIntervalMs(0.5)).toBe(1_000);
    expect(DEFAULT_LOCK_TTL_SECONDS).toBe(20);
  });
});

describe("holdRunLock", () => {
  test("renews on the interval and releases once", async () => {
    const renewed: unknown[] = [];
    let releases = 0;
    const lock = holdRunLock({
      ...identity,
      ttlSeconds: 20,
      heartbeatMs: 5,
      renew: async (input) => {
        renewed.push(input);
        return { ttlSeconds: input.ttlSeconds };
      },
      release: async () => {
        releases += 1;
      },
    });
    await wait(30);
    expect(lock.renewals).toBeGreaterThan(0);
    expect(renewed[0]).toMatchObject({ ...identity, ttlSeconds: 20 });
    await Promise.all([lock.release("done"), lock.release("again")]);
    expect(releases).toBe(1);
    expect(lock.active).toBe(false);
    const after = lock.renewals;
    await wait(20);
    expect(lock.renewals).toBe(after);
  });

  test("a completed renewal stops the heartbeat quietly", async () => {
    let calls = 0;
    const lock = holdRunLock({
      ...identity,
      ttlSeconds: 20,
      heartbeatMs: 5,
      renew: async () => {
        calls += 1;
        return { status: "completed" as const };
      },
      release: async () => {},
    });
    await wait(40);
    expect(calls).toBe(1);
    expect(lock.active).toBe(false);
    await lock.release();
  });

  test("a failed renewal tells the caller once and stops renewing", async () => {
    const lost: unknown[] = [];
    let calls = 0;
    const lock = holdRunLock({
      ...identity,
      ttlSeconds: 20,
      heartbeatMs: 5,
      renew: async () => {
        calls += 1;
        throw Object.assign(new Error("lock lost"), {
          status: 409,
          retryable: false,
        });
      },
      release: async () => {},
      onLost: (error) => lost.push(error),
    });
    await wait(40);
    expect(calls).toBe(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as Error).message).toBe("lock lost");
    expect(lock.active).toBe(false);
    await lock.release();
  });

  test("a retryable renewal failure is retried before giving up", async () => {
    const lost: unknown[] = [];
    let calls = 0;
    const lock = holdRunLock({
      ...identity,
      ttlSeconds: 20,
      heartbeatMs: 5,
      retryBaseMs: 5,
      retryMaxMs: 10,
      renew: async () => {
        calls += 1;
        if (calls < 3) {
          const error = Object.assign(new Error("gateway 503"), {
            status: 503,
            retryable: true,
          });
          throw error;
        }
        return { ttlSeconds: 20 };
      },
      release: async () => {},
      onLost: (error) => lost.push(error),
    });
    await wait(60);
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(lost).toHaveLength(0);
    expect(lock.active).toBe(true);
    await lock.release();
  });

  test("a non-retryable renewal failure (409 lock lost) tells the caller at once", async () => {
    const lost: unknown[] = [];
    let calls = 0;
    const lock = holdRunLock({
      ...identity,
      ttlSeconds: 20,
      heartbeatMs: 5,
      retryBaseMs: 5,
      renew: async () => {
        calls += 1;
        const error = Object.assign(new Error("lock lost"), {
          status: 409,
          retryable: false,
        });
        throw error;
      },
      release: async () => {},
      onLost: (error) => lost.push(error),
    });
    await wait(30);
    expect(calls).toBe(1);
    expect(lost).toHaveLength(1);
    expect(lock.active).toBe(false);
    await lock.release();
  });

  test("a failing release is swallowed: the TTL is the backstop", async () => {
    const lock = holdRunLock({
      ...identity,
      ttlSeconds: 20,
      heartbeatMs: 1_000,
      renew: async () => ({}),
      release: async () => {
        throw new Error("platform unreachable");
      },
    });
    await expect(lock.release("cleanup")).resolves.toBeUndefined();
  });

  test("a throwing onLost handler does not escape the timer", async () => {
    const lock = holdRunLock({
      ...identity,
      ttlSeconds: 20,
      heartbeatMs: 5,
      renew: async () => {
        throw Object.assign(new Error("gone"), {
          status: 409,
          retryable: false,
        });
      },
      release: async () => {},
      onLost: () => {
        throw new Error("abort handler blew up");
      },
    });
    await wait(30);
    expect(lock.active).toBe(false);
    await lock.release();
  });
});
