/**
 * Running queued research work (WS-04; 08 §2; 09 §2 WS-04).
 *
 * The queue owns leases and retries (`server/src/work/queue.ts`); the ledger owns what happened
 * (`server/src/work/tasks.ts`). A research request is offered on both under the same key, so a
 * replayed lease or a second replica collides with the row that is already there. The runner claims
 * due items, runs `runResearchTask` (which never throws for the pipeline's own failure — that is a
 * failed run row and receipt), finishes the queue item, and leaves the lease released when
 * something around the ledger threw.
 *
 * `runResearchTask` is injected so the runner can be tested without a database, and the transport
 * is injected so nothing here ever dials a vendor on its own.
 */

import { type Repeating, repeatAfterEach } from "./loop";
import type { WorkItem, WorkQueue } from "./queue";
import {
  type ResearchConfig,
  type ResearchRequest,
  type ResearchTransport,
  runResearchTask,
} from "./research";
import type { TaskLedger } from "./tasks";

/** The queue kind research items are offered under. */
export const RESEARCH_QUEUE_KIND = "research" as const;

export type ResearchPayload = {
  objective: string;
  botId: string;
  actorId: string;
  sessionId?: string;
  requestedUrls?: string[];
  preferences?: string[];
  config?: ResearchConfig;
};

/** Validate a claimed queue payload; returns null when it cannot be run. */
export function researchPayload(
  payload: Record<string, unknown>,
): ResearchPayload | null {
  const objective = payload.objective;
  const botId = payload.botId;
  const actorId = payload.actorId;
  if (
    typeof objective !== "string" ||
    !objective.trim() ||
    typeof botId !== "string" ||
    !botId ||
    typeof actorId !== "string" ||
    !actorId
  )
    return null;
  const strings = (value: unknown) =>
    Array.isArray(value) && value.every((item) => typeof item === "string")
      ? (value as string[])
      : undefined;
  const requestedUrls = strings(payload.requestedUrls);
  const preferences = strings(payload.preferences);
  return {
    objective,
    botId,
    actorId,
    ...(typeof payload.sessionId === "string"
      ? { sessionId: payload.sessionId }
      : {}),
    ...(requestedUrls ? { requestedUrls } : {}),
    ...(preferences ? { preferences } : {}),
    ...(payload.config && typeof payload.config === "object"
      ? { config: payload.config as ResearchConfig }
      : {}),
  };
}

/**
 * Offer one research request on the queue and the ledger under the same key.
 *
 * The ledger row is the task's identity and the queue item is the work still to do, so the
 * runner offers only the queue (see `runClaimedResearch`): the ledger task is offered at the
 * moment the item is claimed, under the same key, and the queue's unique key is what stops a
 * second replica from offering it twice. Offering the ledger here as well would make the first
 * claim see an `offered: false` task with no run row yet.
 */
export async function offerResearch(options: {
  queue: WorkQueue;
  key: string;
  payload: ResearchPayload;
  runAt?: Date;
}): Promise<{ queued: "queued" | "already" | "refused" }> {
  const queued = await options.queue.offer({
    kind: RESEARCH_QUEUE_KIND,
    key: options.key,
    payload: { ...options.payload },
    ...(options.runAt ? { runAt: options.runAt } : {}),
  });
  return { queued };
}

export type ResearchRunnerDeps = {
  queue: WorkQueue;
  ledger: TaskLedger;
  /** Who holds the lease; one per replica (`workOwner("research")`). */
  owner: string;
  transport?: ResearchTransport;
  /** Default config when a payload carries none. */
  config?: ResearchConfig;
  leaseMs?: number;
  /** Test seams. */
  now?: () => Date;
  runTask?: typeof runResearchTask;
  onError?: (error: unknown, item: WorkItem) => void;
};

/** Run one claimed research item. Returns false when the item was no longer ours to finish. */
export async function runClaimedResearch(
  deps: ResearchRunnerDeps,
  item: WorkItem,
): Promise<boolean> {
  const payload = researchPayload(item.payload);
  const runTask = deps.runTask ?? runResearchTask;
  if (!payload) {
    await deps.queue.release({
      kind: item.kind,
      key: item.key,
      owner: deps.owner,
      delayMs: 0,
      reason: "research payload is missing its objective, botId or actorId",
    });
    return false;
  }
  const config = payload.config ?? deps.config;
  const input: ResearchRequest & { ledger: TaskLedger } = {
    ledger: deps.ledger,
    key: item.key,
    objective: payload.objective,
    botId: payload.botId,
    actorId: payload.actorId,
  };
  if (payload.sessionId) input.sessionId = payload.sessionId;
  if (payload.requestedUrls) input.requestedUrls = payload.requestedUrls;
  if (payload.preferences) input.preferences = payload.preferences;
  if (config) input.config = config;
  if (deps.transport) input.transport = deps.transport;
  if (deps.now) input.at = deps.now();
  await runTask(input);
  // A failed research run is a recorded outcome, not a retry: the ledger owns the failure row and
  // receipt, so the queue item is finished either way rather than re-run for the same key.
  return deps.queue.finish({
    kind: item.kind,
    key: item.key,
    owner: deps.owner,
  });
}

/** Claim due research items once and run each. Returns how many were claimed. */
export async function sweepResearch(deps: ResearchRunnerDeps): Promise<number> {
  const items = await deps.queue.claim({
    kind: RESEARCH_QUEUE_KIND,
    owner: deps.owner,
    leaseMs: deps.leaseMs ?? 120_000,
    limit: 5,
  });
  for (const item of items) {
    try {
      await runClaimedResearch(deps, item);
    } catch (error) {
      deps.onError?.(error, item);
      await deps.queue
        .release({
          kind: item.kind,
          key: item.key,
          owner: deps.owner,
          delayMs: 30_000,
          reason: error instanceof Error ? error.message : String(error),
        })
        .catch(() => undefined);
    }
  }
  return items.length;
}

export type ResearchSweepOptions = {
  everyMs?: number;
  /** Timer seam, so the wiring can be driven without waiting in real time. */
  schedule?: Parameters<typeof repeatAfterEach>[2];
  log?: (line: Record<string, unknown>) => void;
};

/**
 * The production loop: sweep due research items on an interval until stopped.
 *
 * Owned by the API process rather than `worker/`: research routes answer in-process and a single
 * replica deployment runs no worker, so a `run: false` request would otherwise sit on the queue for
 * ever. A failed sweep is logged and the next one retries; an idle sweep logs nothing.
 */
export function startResearchSweep(
  deps: ResearchRunnerDeps,
  options: ResearchSweepOptions = {},
): Repeating {
  const log =
    options.log ??
    ((line) =>
      console.info(JSON.stringify({ type: "research-sweep", ...line })));
  return repeatAfterEach(
    async () => {
      try {
        const claimed = await sweepResearch({
          ...deps,
          onError:
            deps.onError ??
            ((error, item) =>
              log({
                event: "item-error",
                key: item.key,
                error: error instanceof Error ? error.message : String(error),
              })),
        });
        if (claimed > 0) log({ claimed });
      } catch (error) {
        console.error(
          JSON.stringify({
            type: "research-sweep-error",
            error: error instanceof Error ? error.name : "UnknownError",
            timestamp: new Date().toISOString(),
          }),
        );
      }
    },
    options.everyMs ?? 5_000,
    options.schedule,
  );
}
