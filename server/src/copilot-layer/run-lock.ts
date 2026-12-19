/**
 * Wave 3 module 1 - run-lock.
 *
 * The thread run lock is the platform's one-run-at-a-time gate: a conversation somebody is
 * already running in refuses a second run with 409. A run holds the lock by renewing it inside its
 * TTL (the platform default is 20s for the in-repo HTTP run route; the routine path uses 20s too,
 * renewed every 15s), and releases it exactly once when the run ends.
 *
 * This module owns the heartbeat and the release, the two places a lock leaks. It is deliberately
 * transport-agnostic: the caller passes the acquire/renew/release calls (which are the platform
 * client's `ɵacquireThreadLock`/`ɵrenewThreadLock`/`ɵcleanupThreadLock` in production) and gets back
 * a handle it can `release` and `stop` on. The two callers that hold locks - the runtime HTTP run
 * route and the headless routine turn - use the same heartbeat policy so a slow renew fails the
 * same way in both.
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
 *
 * Retry policy parity. A failed renewal is retried with exponential backoff while the lock is still
 * valid, the way the retired runtime's own `startThreadLockHeartbeat` did: the deadline is when the
 * last successful renewal was *sent* plus the `ttlSeconds` it returned (or the fallback TTL), and
 * the heartbeat gives up one second before that. A platform error is retryable when it carries
 * `retryable: true`, or - with no explicit flag - when its status is 5xx, 408 or 429; anything else
 * (a 409 "lock lost") is a definitive loss and calls `onLost` immediately. A renewal that has not
 * settled within `attemptTimeoutMs` (10s) or before the deadline counts as failed.
 */

export type RunLockIdentity = {
  threadId: string;
  runId: string;
};

export type RunLockRenewResponse = {
  ttlSeconds?: number;
  status?: "renewed" | "completed";
};

export type RunLockHeartbeatOptions = RunLockIdentity & {
  /** Lock lifetime the platform granted. Renewals are scheduled inside it. */
  ttlSeconds: number;
  /** Overrides the default `ttl * 750ms` interval. Tests use it to avoid waiting out a TTL. */
  heartbeatMs?: number;
  /** Overrides the initial deadline (the TTL from acquisition minus the time since). */
  initialTtlSeconds?: number;
  /** Overrides the per-attempt timeout, default 10s. */
  attemptTimeoutMs?: number;
  /** Overrides the first retry delay, default 1s. */
  retryBaseMs?: number;
  /** Overrides the largest retry delay, default 8s. */
  retryMaxMs?: number;
  /** Renews the lock. Rejecting means the lock is gone unless the error is retryable. */
  renew: (
    input: RunLockIdentity & { ttlSeconds: number; signal?: AbortSignal },
  ) => Promise<RunLockRenewResponse | unknown>;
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
const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 8_000;
const DEADLINE_SAFETY_MARGIN_MS = 1_000;

/** The interval between renewals for a given TTL: comfortably inside it, never under a second. */
export function lockHeartbeatIntervalMs(ttlSeconds: number): number {
  return Math.max(1_000, ttlSeconds * 750);
}

/**
 * Whether a failed renewal may succeed if retried. A lost lock is a 409 the platform marks
 * `retryable: false`; server failures (5xx), timeouts and network errors are worth retrying while
 * the lock is still valid.
 */
export function isRetryableLockRenewalError(error: unknown): boolean {
  if (error instanceof Error && "status" in error) {
    const value = error as Error & { status?: unknown; retryable?: unknown };
    if (typeof value.retryable === "boolean") return value.retryable;
    return (
      typeof value.status === "number" &&
      (value.status >= 500 || value.status === 408 || value.status === 429)
    );
  }
  return true;
}

/**
 * Hold a thread lock open while a run works, and release it once when the run ends.
 *
 * The lock is assumed to have been acquired already (the acquire is a separate call whose result -
 * the join token, the canonical thread/run ids - the caller needs before it can start the run).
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
  const attemptTimeoutMs =
    options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
  const fallbackTtlSeconds =
    typeof ttlSeconds === "number" &&
    Number.isFinite(ttlSeconds) &&
    ttlSeconds > 0
      ? ttlSeconds
      : DEFAULT_LOCK_TTL_SECONDS;

  let renewals = 0;
  let running = true;
  let releasePromise: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failedAttempts = 0;
  let deadline =
    Date.now() +
    (typeof options.initialTtlSeconds === "number" &&
    Number.isFinite(options.initialTtlSeconds)
      ? options.initialTtlSeconds
      : fallbackTtlSeconds) *
      1_000;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const stop = () => {
    if (!running) return;
    running = false;
    clearTimer();
  };

  const remainingMs = () => deadline - DEADLINE_SAFETY_MARGIN_MS - Date.now();

  const schedule = (delayMs: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      void attempt();
    }, delayMs);
    timer.unref?.();
  };

  const lose = (error: unknown) => {
    stop();
    try {
      options.onLost?.(error);
    } catch {
      // The caller's abort handler is an observer; a throwing one must not escape the timer.
    }
  };

  const attempt = async () => {
    if (!running) return;
    renewals += 1;
    const timeoutMs = Math.min(attemptTimeoutMs, remainingMs());
    if (timeoutMs <= 0) {
      lose(new Error("Thread lock expired before it could be renewed"));
      return;
    }
    const sentAt = Date.now();
    const controller = new AbortController();
    let response: RunLockRenewResponse | undefined;
    try {
      response = (await withTimeout(
        Promise.resolve().then(() =>
          options.renew({ ...identity, ttlSeconds, signal: controller.signal }),
        ),
        timeoutMs,
        () => controller.abort(),
      )) as RunLockRenewResponse | undefined;
    } catch (error) {
      if (running) handleFailure(error);
      return;
    }
    if (!running) return;
    failedAttempts = 0;
    if (response?.status === "completed") {
      stop();
      return;
    }
    const granted =
      typeof response?.ttlSeconds === "number" && response.ttlSeconds > 0
        ? response.ttlSeconds
        : fallbackTtlSeconds;
    deadline = sentAt + granted * 1_000;
    const remaining = remainingMs();
    schedule(intervalMs < remaining ? intervalMs : 0);
  };

  const handleFailure = (error: unknown) => {
    if (!isRetryableLockRenewalError(error)) {
      lose(error);
      return;
    }
    const delayMs = Math.min(retryBaseMs * 2 ** failedAttempts, retryMaxMs);
    failedAttempts += 1;
    const remaining = remainingMs();
    if (delayMs >= remaining) {
      lose(error);
      return;
    }
    schedule(delayMs);
  };

  // A renewal that rejects for a reason the platform marked non-retryable is a lost lock, and the
  // caller is told at once; a transient failure is retried until the lock's deadline.

  const firstDelay = intervalMs < remainingMs() ? intervalMs : 0;
  schedule(firstDelay);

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

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      onTimeout();
      reject(
        new Error(`Thread lock renewal did not settle within ${timeoutMs}ms`),
      );
    }, timeoutMs);
    timeout.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}
