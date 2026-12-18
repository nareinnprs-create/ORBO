/**
 * Wave 3 module 1 — run-lock.
 *
 * The thread run lock is the platform's one-run-at-a-time gate: a conversation somebody is
 * already running in refuses a second run with 409. A run holds the lock by renewing it inside its
 * TTL (the platform default is 20s for the runtime's own handler; the routine path uses 20s too,
 * renewed every 15s), and releases it exactly once when the run ends.
 *
 * This module owns the heartbeat and the release, the two places a lock leaks. It is deliberately
 * transport-agnostic: the caller passes the acquire/renew/release calls (which are the platform
 * client's `ɵacquireThreadLock`/`ɵrenewThreadLock`/`ɵcleanupThreadLock` in production) and gets back
 * a handle it can `renewNow`, `release` and `stop` on. The two callers that hold locks — the
 * runtime HTTP run route and the headless routine turn — use the same heartbeat policy so a slow
 * renew fails the same way in both.
 *
 * The rules, restated so a future reader does not have to re-derive them:
 *  - The heartbeat renews at `ttl * 750/1000`, comfortably inside the TTL, so one slow request does
 *    not drop a lock we still hold. It is `unref`'d so a pending renewal cannot hold a one-shot
 *    process open.
 *  - A renew that answers `{ status: "completed" }` means the platform ended the run already: the
 *    heartbeat stops quietly.
 *  - A renew that fails means we no longer hold the lock (someone else is in the thread). The
 *    heartbeat stops and the caller is told through `onLost`, exactly once, so it can abort the run
 *    rather than writing into somebody else's.
 *  - `release()` is idempotent and never throws: the TTL is the backstop if the platform cannot be
 *    reached, and a cleanup failure must not replace the real outcome of the run.
 */

export type RunLockIdentity = {
  threadId: string;
  runId: string;
};

export type RunLockHeartbeatOptions = RunLockIdentity & {
  /** Lock lifetime the platform granted. Renewals are scheduled inside it. */
  ttlSeconds: number;
  /** Overrides the default `ttl * 750ms` interval. Tests use it to avoid waiting out a TTL. */
  heartbeatMs?: number;
  /** Renews the lock. Rejecting means the lock is gone. */
  renew: (
    input: RunLockIdentity & { ttlSeconds: number },
  ) => Promise<{ status?: "renewed" | "completed" } | unknown>;
  /** Releases the lock. Must not throw for a lock that is already gone. */
  release: (input: RunLockIdentity) => Promise<void>;
  /** Called once if a renewal fails: the caller should abort the run it was driving. */
  onLost?: (error: unknown) => void;
};

export type RunLockHeartbeat = {
  /** The current renewal count, for tests and diagnostics. */
  readonly renewals: number;
  /** Whether the heartbeat is still running. */
  readonly active: boolean;
  /** Stops renewing and releases the lock. Idempotent; resolves when the release call settles. */
  release(reason?: string): Promise<void>;
  /** Stops renewing without releasing (the caller is taking over the cleanup). */
  stop(): void;
};

export const DEFAULT_LOCK_TTL_SECONDS = 20;

/** The interval between renewals for a given TTL: comfortably inside it, never under a second. */
export function lockHeartbeatIntervalMs(ttlSeconds: number): number {
  return Math.max(1_000, ttlSeconds * 750);
}

/**
 * Hold a thread lock open while a run works, and release it once when the run ends.
 *
 * The lock is assumed to have been acquired already (the acquire is a separate call whose result —
 * the join token, the canonical thread/run ids — the caller needs before it can start the run).
 * This starts the heartbeat immediately.
 */
export function holdRunLock(
  options: RunLockHeartbeatOptions,
): RunLockHeartbeat {
  const identity: RunLockIdentity = {
    threadId: options.threadId,
    runId: options.runId,
  };
  const ttlSeconds = options.ttlSeconds;
  const intervalMs = options.heartbeatMs ?? lockHeartbeatIntervalMs(ttlSeconds);

  let renewals = 0;
  let running = true;
  let releasePromise: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = () => {
    if (!running) return;
    running = false;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const tick = () => {
    if (!running) return;
    renewals += 1;
    void Promise.resolve()
      .then(() => options.renew({ ...identity, ttlSeconds }))
      .then(
        (response) => {
          const status = (response as { status?: unknown } | null)?.status;
          if (status === "completed") stop();
        },
        (error: unknown) => {
          if (!running) return;
          stop();
          try {
            options.onLost?.(error);
          } catch {
            // The caller's abort handler is an observer; a throwing one must not escape the timer.
          }
        },
      );
  };

  timer = setInterval(tick, intervalMs);
  timer.unref?.();

  return {
    get renewals() {
      return renewals;
    },
    get active() {
      return running;
    },
    stop,
    release(reason?: string) {
      stop();
      releasePromise ??= Promise.resolve()
        .then(() => options.release(identity))
        .catch((error) => {
          console.error("Failed to cleanup thread lock:", reason ?? "", error);
        });
      return releasePromise;
    },
  };
}
