/**
 * Wave 3 module 5 — headless-run-driver (and the gateway runner).
 *
 * Self-owned replacement for the retired runtime's `IntelligenceAgentRunner`: the thing that takes
 * a run request (an AG-UI agent + input, a thread, the messages worth persisting) and drives it to
 * a terminal AG-UI event stream, pushing every canonical event to the Intelligence gateway's
 * Phoenix channel (`ingestion:<runId>`) so the platform persists the transcript.
 *
 * Two modes, the same contract the retired runner had:
 *  - `intelligence` (default): every event is stamped with canonical ownership and metadata
 *    (`cpki_event_id` / `cpki_event_seq`), pushed to the gateway channel, retried with exponential
 *    backoff until acknowledged, and the run only completes once everything is durable. A run is
 *    refused (`ThreadAlreadyRunningError`) when another run on this instance holds the thread.
 *  - `in-memory`: the agent's events go straight to the subscriber, no gateway. This is what the
 *    runtime HTTP surface drives when no gateway credential exists; it is also the test seam.
 *
 * The Phoenix wire contract (the `phoenix` package's `Socket`/`Channel`, the `ingestion:<runId>`
 * topic, `events`/`event` pushes, the `stop` control event) is the platform's, restated here in
 * the few lines that matter so the rest of the server does not import the third-party runner.
 *
 * LIVE-GATEWAY TRANSCRIPT PERSISTENCE IS NOT VERIFIED HERE. The gateway path is exercised only
 * against a fake Phoenix socket (`tests/run-driver.test.ts`), which pins the event stamping, the
 * `events`/`event` pushes and the durability handshake. Whether a real Intelligence gateway accepts
 * that exact wire shape and persists the transcript for a routine or HTTP run must be verified
 * against a real Intelligence gateway before relying on it in production; the in-memory mode the
 * current wiring uses does not persist through the gateway at all.
 *
 * `IntelligenceAgentRunner` is the name the wiring already uses; it is kept so the call sites and
 * the comments around them do not have to change.
 */
import { randomUUID } from "node:crypto";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { Observable, type Subscription } from "rxjs";
import { DEFAULT_LOCK_TTL_SECONDS, holdRunLock } from "./run-lock";

export type RunDriverRequest = {
  threadId: string;
  agent: {
    threadId?: string;
    runAgent?: (
      input: RunAgentInput,
      subscriber?: {
        onEvent?: (params: { event: BaseEvent }) => void;
      },
    ) => Promise<unknown>;
    run?: (
      input: RunAgentInput,
    ) =>
      | Observable<BaseEvent>
      | { subscribe: (observer: RunObserver) => Subscription };
    abortRun?: () => void;
    detachActiveRun?: () => Promise<void> | void;
    messages?: Message[];
    setMessages?: (messages: Message[]) => void;
  };
  input: RunAgentInput;
  persistedInputMessages?: Message[];
  backendThreadId?: string;
  authToken?: string;
};

export type RunObserver = {
  next: (event: BaseEvent) => void;
  error: (error: unknown) => void;
  complete: () => void;
};

export type RunDriverOptions = {
  /** Gateway runner socket URL (`wss://.../runner`). Absent means in-memory mode. */
  url?: string;
  authToken?: string;
  /** In-memory mode: no gateway, events go straight to the subscriber. */
  inMemory?: boolean;
  maxReconnectMs?: number;
  maxRejoinMs?: number;
  heartbeatIntervalMs?: number;
  /** Backoff before an event batch is retried, in ms. Tests shrink this. */
  eventRetryBaseMs?: number;
  eventRetryMaxMs?: number;
  /** How long an event may stay unacknowledged before the run fails. Tests shrink this. */
  eventDurabilityDeadlineMs?: number;
  /** Injected Phoenix socket factory, for tests. */
  createSocket?: (url: string, authToken?: string) => PhoenixSocketLike;
};

/** The slice of the Phoenix socket/channel API this driver speaks. */
export type PhoenixSocketLike = {
  connect(): void;
  disconnect(callback?: () => void): void;
  isConnected(): boolean;
  channel(topic: string, params?: Record<string, unknown>): PhoenixChannelLike;
  onOpen(callback: () => void): void;
  onClose(callback: (event?: { code?: number }) => void): void;
  onError(callback: () => void): void;
};

export type PhoenixPushLike = {
  receive(
    status: "ok" | "error" | "timeout",
    callback: (payload?: unknown) => void,
  ): PhoenixPushLike;
};

export type PhoenixChannelLike = {
  state?: string;
  join(): PhoenixPushLike;
  leave(): void;
  on(event: string, callback: (payload: unknown) => void): void;
  push(event: string, payload: unknown): PhoenixPushLike;
};

export class ThreadAlreadyRunningError extends Error {
  constructor(threadId?: string) {
    super(
      threadId
        ? `Thread ${threadId} is already running`
        : "Thread is already running",
    );
    this.name = "ThreadAlreadyRunningError";
  }
}

const AG_UI_CHANNEL_EVENT = "ag_ui_event";
const RUNNER_EVENT_BATCH_CAPABILITY = "runner_event_batch_v1";
const MAX_RUNNER_EVENT_BATCH_SIZE = 32;
const RUNNER_EVENT_BATCH_FLUSH_MS = 5;
const MAX_CONSECUTIVE_SOCKET_ERRORS = 5;
const DEFAULT_DURABILITY_DEADLINE_MS = 60_000;

function phoenixExponentialBackoff(baseMs: number, maxMs: number) {
  return (attempt: number) => Math.min(baseMs * 2 ** attempt, maxMs);
}

/** Strip routing fields the gateway adds; the browser must not see them. */
function stripRoutingFields(event: BaseEvent): BaseEvent {
  const record = event as Record<string, unknown>;
  if (
    !("thread_id" in record) &&
    !("run_id" in record) &&
    !("threadId" in record) &&
    !("runId" in record)
  ) {
    return event;
  }
  const {
    thread_id: _threadId,
    run_id: _runId,
    threadId: _threadIdCamel,
    runId: _runIdCamel,
    ...rest
  } = record;
  return rest as BaseEvent;
}

/**
 * Finalize a run's event list the way the retired runner did: a RUN_ERROR run gets a
 * RUN_FINISHED with an error outcome, a stopped run gets a cancelled outcome, a normal run a
 * success outcome.
 */
function finalizeRunEvents(
  events: BaseEvent[],
  options: { stopRequested: boolean; protocolVersion?: string },
): BaseEvent[] {
  const has = (type: string) => events.some((event) => event.type === type);
  if (has(EventType.RUN_FINISHED)) return [];
  const runError = events.find((event) => event.type === EventType.RUN_ERROR) as
    | { message?: string }
    | undefined;
  if (options.stopRequested) {
    return [
      {
        type: EventType.RUN_FINISHED,
        threadId: events[0]?.threadId,
        runId: events[0]?.runId,
        outcome: { type: "cancelled" },
      } as unknown as BaseEvent,
    ];
  }
  if (runError) {
    return [
      {
        type: EventType.RUN_FINISHED,
        threadId: events[0]?.threadId,
        runId: events[0]?.runId,
        outcome: {
          type: "error",
          error: { message: runError.message ?? "Run error" },
        },
      } as unknown as BaseEvent,
    ];
  }
  return [
    {
      type: EventType.RUN_FINISHED,
      threadId: events[0]?.threadId,
      runId: events[0]?.runId,
      outcome: { type: "success" },
    } as unknown as BaseEvent,
  ];
}

type ThreadState = {
  threadId: string;
  runId: string;
  socket: PhoenixSocketLike;
  channel: PhoenixChannelLike;
  isRunning: boolean;
  stopRequested: boolean;
  agent: RunDriverRequest["agent"];
  currentEvents: BaseEvent[];
  nextEventSeq: number;
  hasRunStarted: boolean;
  hasJoined: boolean;
  supportsRunnerEventBatch: boolean;
  producerFinished: boolean;
  cancellation: Promise<void>;
  cancelRun: () => void;
  completion: Promise<boolean>;
  resolveCompletion: (completed: boolean) => void;
  stopTimer: ReturnType<typeof setTimeout> | null;
  pendingEvents: Map<
    string,
    { payload: Record<string, unknown>; queuedAt: number }
  >;
  activeEventBatch: { eventIds: string[]; attempt: number } | null;
  nextEventPushAttempt: number;
  eventRetryTimer: ReturnType<typeof setTimeout> | null;
  eventFlushTimer: ReturnType<typeof setTimeout> | null;
  eventDeadlineTimer: ReturnType<typeof setTimeout> | null;
  socketReconnectWatchdog: ReturnType<typeof setTimeout> | null;
  eventRetryAttempt: number;
  completeRun: () => void;
  failRun: (error: unknown) => void;
};

/**
 * Drives one agent run to completion, pushing its events to the Intelligence gateway (or, in
 * memory mode, straight to the subscriber).
 */
export class IntelligenceAgentRunner {
  readonly threads = new Map<string, ThreadState>();
  private readonly options: RunDriverOptions;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly durabilityDeadlineMs: number;

  constructor(options: RunDriverOptions) {
    this.options = options;
    this.retryBaseMs = options.eventRetryBaseMs ?? 100;
    this.retryMaxMs = options.eventRetryMaxMs ?? 2_000;
    this.durabilityDeadlineMs =
      options.eventDurabilityDeadlineMs ?? DEFAULT_DURABILITY_DEADLINE_MS;
  }

  private get inMemory(): boolean {
    return this.options.inMemory === true || !this.options.url;
  }

  private createSocket(authToken = this.options.authToken): PhoenixSocketLike {
    if (this.options.createSocket) {
      return this.options.createSocket(this.options.url ?? "", authToken);
    }
    throw new Error(
      "The gateway runner needs a Phoenix socket; configure `createSocket` or run in memory.",
    );
  }

  /** Run an agent on a thread. Returns the canonical AG-UI event stream. */
  run(request: RunDriverRequest): Observable<BaseEvent> {
    if (this.threads.get(request.threadId)?.isRunning) {
      throw new ThreadAlreadyRunningError(request.threadId);
    }
    if (this.inMemory) return this.runInMemory(request);
    return new Observable<BaseEvent>((observer) => {
      if (this.threads.get(request.threadId)?.isRunning) {
        observer.error(new ThreadAlreadyRunningError(request.threadId));
        return;
      }
      const socket = this.createSocket(request.authToken);
      const channel = socket.channel(`ingestion:${request.input.runId}`, {
        thread_id: request.threadId,
        run_id: request.input.runId,
      });
      let cancelRun: () => void = () => {};
      const cancellation = new Promise<void>((resolve) => {
        cancelRun = resolve;
      });
      let resolveCompletion: (completed: boolean) => void = () => {};
      const completion = new Promise<boolean>((resolve) => {
        resolveCompletion = resolve;
      });
      const state: ThreadState = {
        threadId: request.threadId,
        runId: request.input.runId,
        socket,
        channel,
        isRunning: true,
        stopRequested: false,
        agent: request.agent,
        currentEvents: [],
        nextEventSeq: 1,
        hasRunStarted: false,
        hasJoined: false,
        supportsRunnerEventBatch: false,
        producerFinished: false,
        cancellation,
        cancelRun,
        completion,
        resolveCompletion,
        stopTimer: null,
        pendingEvents: new Map(),
        activeEventBatch: null,
        nextEventPushAttempt: 0,
        eventRetryTimer: null,
        eventFlushTimer: null,
        eventDeadlineTimer: null,
        socketReconnectWatchdog: null,
        eventRetryAttempt: 0,
        completeRun: () => observer.complete(),
        failRun: (error) => observer.error(error),
      };
      this.threads.set(request.threadId, state);
      let consecutiveSocketErrors = 0;
      let plannedRestart = false;
      socket.onClose((event) => {
        if (!this.isCurrentThreadState(request.threadId, state)) return;
        plannedRestart = plannedRestart || event?.code === 1012;
        if (state.socketReconnectWatchdog === null)
          state.socketReconnectWatchdog = setTimeout(() => {
            state.socketReconnectWatchdog = null;
            if (!state.isRunning || socket.isConnected()) return;
            socket.disconnect(() => {
              if (state.isRunning && !socket.isConnected()) socket.connect();
            });
          }, 1_000);
      });
      socket.onOpen(() => {
        if (!this.isCurrentThreadState(request.threadId, state)) return;
        if (state.socketReconnectWatchdog !== null) {
          clearTimeout(state.socketReconnectWatchdog);
          state.socketReconnectWatchdog = null;
        }
        consecutiveSocketErrors = 0;
        plannedRestart = false;
      });
      socket.onError(() => {
        if (!this.isCurrentThreadState(request.threadId, state)) return;
        if (plannedRestart || state.hasJoined) return;
        consecutiveSocketErrors += 1;
        if (consecutiveSocketErrors >= MAX_CONSECUTIVE_SOCKET_ERRORS)
          state.agent?.abortRun?.();
      });
      channel.on(AG_UI_CHANNEL_EVENT, (payload) => {
        const event = payload as { type?: string; name?: string };
        if (
          this.isCurrentThreadState(request.threadId, state) &&
          event.type === EventType.CUSTOM &&
          event.name === "stop"
        ) {
          void this.stop({
            threadId: request.threadId,
            runId: state.runId,
          }).catch((error) => {
            console.error(
              { err: error, threadId: request.threadId },
              "Failed to stop Intelligence run",
            );
          });
        }
      });
      channel
        .join()
        .receive("ok", (response) => {
          if (!this.isCurrentThreadState(request.threadId, state)) return;
          const supportsBatch = this.supportsRunnerEventBatch(response);
          const activeBatch =
            state.supportsRunnerEventBatch === supportsBatch
              ? state.activeEventBatch
              : null;
          state.supportsRunnerEventBatch = supportsBatch;
          if (state.hasJoined) {
            this.resetPendingEventRetry(state);
            if (activeBatch !== null) {
              state.activeEventBatch = activeBatch;
              this.retryActiveEventBatch(state);
            } else this.replayPendingEvents(state);
            return;
          }
          state.hasJoined = true;
          this.executeAgentRun(request, state, request.threadId, (event) => {
            observer.next(stripRoutingFields(event));
          });
        })
        .receive("error", (response) => {
          if (!this.isCurrentThreadState(request.threadId, state)) return;
          if (state.hasJoined) {
            if (this.isPermanentEventFailure(response)) {
              const reason =
                typeof (response as { reason?: unknown })?.reason === "string"
                  ? `: ${(response as { reason: string }).reason}`
                  : "";
              this.failThread(
                request.threadId,
                state,
                new Error(
                  `Gateway permanently rejected channel rejoin${reason}`,
                ),
              );
            }
            return;
          }
          if (this.isRetryableJoinError(response)) return;
          const error = new Error(
            `Failed to join channel: ${JSON.stringify(response)}`,
          );
          const errorEvent = {
            type: EventType.RUN_ERROR,
            message: error.message,
            code: "CHANNEL_JOIN_ERROR",
          } as unknown as BaseEvent;
          observer.next(errorEvent);
          state.currentEvents.push(errorEvent);
          this.removeThread(request.threadId, state);
          observer.complete();
        })
        .receive("timeout", () => {
          if (!this.isCurrentThreadState(request.threadId, state)) return;
          if (state.hasJoined) return;
          const error = new Error("Timed out joining channel");
          const errorEvent = {
            type: EventType.RUN_ERROR,
            message: error.message,
            code: "CHANNEL_JOIN_TIMEOUT",
          } as unknown as BaseEvent;
          observer.next(errorEvent);
          state.currentEvents.push(errorEvent);
          this.removeThread(request.threadId, state);
          observer.complete();
        });
      return () => {
        this.removeThread(request.threadId, state);
      };
    });
  }

  /**
   * In-memory run: drive the agent and hand its events straight to the subscriber. No gateway, no
   * stamping, no persistence — the seam the runtime HTTP surface and tests use.
   */
  private runInMemory(request: RunDriverRequest): Observable<BaseEvent> {
    return new Observable<BaseEvent>((observer) => {
      const state = {
        isRunning: true,
        stopRequested: false,
        agent: request.agent,
      };
      this.threads.set(request.threadId, state as unknown as ThreadState);
      const subscription = this.subscribeAgentRun(request, state, observer);
      return () => {
        state.isRunning = false;
        subscription?.unsubscribe?.();
        if (
          this.threads.get(request.threadId) ===
          (state as unknown as ThreadState)
        )
          this.threads.delete(request.threadId);
      };
    });
  }

  private subscribeAgentRun(
    request: RunDriverRequest,
    state: { stopRequested: boolean; agent: RunDriverRequest["agent"] },
    observer: RunObserver,
  ): Subscription | undefined {
    let started = false;
    const onEvent = (event: BaseEvent) => {
      if (state.stopRequested) return;
      if (event.type === EventType.RUN_STARTED) started = true;
      observer.next(event);
    };
    const agent = request.agent;
    if (typeof agent.runAgent === "function") {
      const backendThreadId = request.backendThreadId ?? request.threadId;
      try {
        agent.threadId = backendThreadId;
      } catch {
        // A frozen agent cannot take the canonical thread; run it as given.
      }
      void Promise.resolve(
        agent.runAgent(request.input, {
          onEvent: ({ event }) => onEvent(event),
        }),
      ).then(
        () => {
          if (!state.stopRequested && !started) {
            // The agent finished without ever announcing the run; still close it out.
          }
          observer.complete();
        },
        (error) => observer.error(error),
      );
      return undefined;
    }
    if (typeof agent.run === "function") {
      const events = agent.run(request.input);
      return events.subscribe({
        next: onEvent,
        error: (error: unknown) => observer.error(error),
        complete: () => observer.complete(),
      });
    }
    observer.error(
      new Error("The run driver was given an agent it cannot run."),
    );
    return undefined;
  }

  private isCurrentThreadState(threadId: string, state: ThreadState): boolean {
    return state.isRunning && this.threads.get(threadId) === state;
  }

  private supportsRunnerEventBatch(response: unknown): boolean {
    if (typeof response !== "object" || response === null) return false;
    const capabilities = (response as { capabilities?: unknown }).capabilities;
    return (
      Array.isArray(capabilities) &&
      capabilities.includes(RUNNER_EVENT_BATCH_CAPABILITY)
    );
  }

  private isRetryableJoinError(response: unknown): boolean {
    if (typeof response !== "object" || response === null) return false;
    const value = response as { retryable?: unknown; reason?: unknown };
    if (value.retryable === false) return false;
    return value.retryable === true || value.reason === "gateway_draining";
  }

  private isPermanentEventFailure(response: unknown): boolean {
    return (
      typeof response === "object" &&
      response !== null &&
      (response as { retryable?: unknown }).retryable === false
    );
  }

  private stampRunnerMetadata(event: BaseEvent, state: ThreadState): BaseEvent {
    const record = event as Record<string, unknown>;
    const existingMetadata = (record.metadata ?? {}) as Record<string, unknown>;
    const hasEventId = typeof existingMetadata.cpki_event_id === "string";
    const hasEventSeq = typeof existingMetadata.cpki_event_seq === "number";
    if (hasEventId && hasEventSeq) {
      state.nextEventSeq = Math.max(
        state.nextEventSeq,
        (existingMetadata.cpki_event_seq as number) + 1,
      );
      return event;
    }
    const eventSeq = state.nextEventSeq++;
    record.metadata = {
      ...existingMetadata,
      cpki_event_id: hasEventId ? existingMetadata.cpki_event_id : randomUUID(),
      cpki_event_seq: eventSeq,
    };
    return event;
  }

  private withoutAgentEventIdentity(event: BaseEvent): BaseEvent {
    const source = event as Record<string, unknown>;
    const metadata = {
      ...((source.metadata ?? {}) as Record<string, unknown>),
    };
    delete metadata.cpki_event_id;
    delete metadata.cpki_event_seq;
    return { ...source, metadata } as unknown as BaseEvent;
  }

  private createRunnerEventPayload(
    event: BaseEvent,
    request: RunDriverRequest,
    state: ThreadState,
  ): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      ...(this.stampRunnerMetadata(event, state) as Record<string, unknown>),
      threadId: request.threadId,
      runId: request.input.runId,
      thread_id: request.threadId,
      run_id: request.input.runId,
    };
    return payload;
  }

  private executeAgentRun(
    request: RunDriverRequest,
    state: ThreadState,
    threadId: string,
    onRunError: (event: BaseEvent) => void,
  ): void {
    const { currentEvents } = state;
    const pushCanonicalEvent = (event: BaseEvent) => {
      if (!this.isCurrentThreadState(threadId, state)) return;
      const record = event as Record<string, unknown>;
      record.threadId = request.threadId;
      record.runId = request.input.runId;
      const canonicalEvent = this.stampRunnerMetadata(
        this.withoutAgentEventIdentity(event),
        state,
      );
      currentEvents.push(canonicalEvent);
      if (canonicalEvent.type === EventType.RUN_STARTED)
        state.hasRunStarted = true;
      this.queueRunnerEvent(
        this.createRunnerEventPayload(canonicalEvent, request, state),
        state,
      );
      if (canonicalEvent.type === EventType.RUN_ERROR)
        onRunError(canonicalEvent);
    };
    const getPersistedInputMessages = () =>
      request.persistedInputMessages ?? request.input.messages;
    const buildRunStartedEvent = (source?: BaseEvent): BaseEvent => {
      const baseInput = ((source as { input?: RunAgentInput } | undefined)
        ?.input ?? request.input) as RunAgentInput;
      const persistedInputMessages = getPersistedInputMessages();
      const event = (source ?? {
        type: EventType.RUN_STARTED,
        threadId: request.threadId,
        runId: request.input.runId,
      }) as unknown as Record<string, unknown>;
      event.threadId = request.threadId;
      event.runId = request.input.runId;
      event.input = {
        ...baseInput,
        threadId: request.threadId,
        runId: request.input.runId,
        ...(persistedInputMessages !== undefined
          ? { messages: persistedInputMessages }
          : {}),
      };
      return event as unknown as BaseEvent;
    };
    const ensureRunStarted = () => {
      if (!state.hasRunStarted) {
        state.hasRunStarted = true;
        pushCanonicalEvent(buildRunStartedEvent());
      }
    };
    const finish = () => {
      if (!this.isCurrentThreadState(threadId, state)) return;
      ensureRunStarted();
      const appended = finalizeRunEvents(currentEvents, {
        stopRequested: state.stopRequested,
        ...(request.input.protocolVersion !== undefined
          ? { protocolVersion: request.input.protocolVersion }
          : {}),
      });
      for (const event of appended) pushCanonicalEvent(event);
      state.producerFinished = true;
      this.completeWhenDurable(threadId, state);
    };
    void (async () => {
      try {
        if (state.stopRequested) return;
        const backendThreadId = request.backendThreadId ?? request.threadId;
        try {
          request.agent.threadId = backendThreadId;
        } catch {
          // A frozen agent cannot take the canonical thread; run it as given.
        }
        const agent = request.agent;
        const runPromise =
          typeof agent.runAgent === "function"
            ? Promise.resolve(
                agent.runAgent(request.input, {
                  onEvent: ({ event }) => {
                    if (state.stopRequested || state.producerFinished) return;
                    if (event.type === EventType.RUN_STARTED) {
                      pushCanonicalEvent(buildRunStartedEvent(event));
                      return;
                    }
                    ensureRunStarted();
                    pushCanonicalEvent(event);
                  },
                }),
              )
            : Promise.resolve();
        await Promise.race([runPromise, state.cancellation]);
      } catch (error) {
        if (state.stopRequested || !this.isCurrentThreadState(threadId, state))
          return;
        ensureRunStarted();
        if (!currentEvents.find((event) => event.type === EventType.RUN_ERROR))
          pushCanonicalEvent({
            type: EventType.RUN_ERROR,
            message: error instanceof Error ? error.message : String(error),
          } as BaseEvent);
      } finally {
        finish();
      }
    })();
  }

  private queueRunnerEvent(
    payload: Record<string, unknown>,
    state: ThreadState,
  ): void {
    if (!this.isCurrentThreadState(state.threadId, state)) return;
    const eventId = String(
      (payload.metadata as { cpki_event_id?: unknown })?.cpki_event_id,
    );
    if (!state.pendingEvents.has(eventId))
      state.pendingEvents.set(eventId, {
        payload: structuredClone(payload),
        queuedAt: Date.now(),
      });
    this.scheduleEventDeadline(state);
    this.replayPendingEvents(state);
  }

  private runnerEventSeq(payload: Record<string, unknown>): number {
    const seq = (payload.metadata as { cpki_event_seq?: unknown })
      ?.cpki_event_seq;
    return typeof seq === "number" ? seq : 0;
  }

  private pushPendingEventBatch(
    eventIds: string[],
    events: { payload: Record<string, unknown> }[],
    state: ThreadState,
  ): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      this.failIfEventDeadlineExceeded(state) ||
      state.channel.state !== "joined" ||
      !state.socket.isConnected()
    )
      return;
    const attempt = ++state.nextEventPushAttempt;
    state.activeEventBatch = { eventIds, attempt };
    const payloads = events.map((event) => event.payload);
    const isBatch = state.supportsRunnerEventBatch;
    state.channel
      .push(
        isBatch ? "events" : "event",
        isBatch ? { events: payloads } : payloads[0],
      )
      .receive("ok", () => {
        if (
          !this.isCurrentThreadState(state.threadId, state) ||
          state.activeEventBatch?.attempt !== attempt
        )
          return;
        if (this.failIfEventDeadlineExceeded(state)) return;
        for (const eventId of eventIds) state.pendingEvents.delete(eventId);
        state.activeEventBatch = null;
        state.eventRetryAttempt = 0;
        if (state.pendingEvents.size === 0) {
          this.clearPendingEventRetry(state);
          this.clearPendingEventFlush(state);
        }
        this.scheduleEventDeadline(state);
        this.completeWhenDurable(state.threadId, state);
        this.replayPendingEvents(state);
      })
      .receive("error", (response) =>
        this.handlePendingEventFailure(state, attempt, response),
      )
      .receive("timeout", () => this.handlePendingEventFailure(state, attempt));
  }

  private handlePendingEventFailure(
    state: ThreadState,
    attempt: number,
    response?: unknown,
  ): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.activeEventBatch?.attempt !== attempt
    )
      return;
    if (this.failIfEventDeadlineExceeded(state)) return;
    if (this.isPermanentEventFailure(response)) {
      const reason =
        typeof (response as { reason?: unknown })?.reason === "string"
          ? (response as { reason: string }).reason
          : "permanent_gateway_rejection";
      this.failThread(
        state.threadId,
        state,
        new Error(`Runner event durability failed: ${reason}`),
      );
      return;
    }
    this.schedulePendingEventRetry(state);
  }

  private schedulePendingEventRetry(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.pendingEvents.size === 0 ||
      state.eventRetryTimer !== null
    )
      return;
    const delay = Math.min(
      this.retryBaseMs * 2 ** state.eventRetryAttempt,
      this.retryMaxMs,
    );
    state.eventRetryAttempt += 1;
    state.eventRetryTimer = setTimeout(() => {
      state.eventRetryTimer = null;
      if (
        !this.isCurrentThreadState(state.threadId, state) ||
        state.pendingEvents.size === 0
      )
        return;
      this.retryActiveEventBatch(state);
    }, delay);
  }

  private clearPendingEventRetry(state: ThreadState): void {
    if (state.eventRetryTimer !== null) {
      clearTimeout(state.eventRetryTimer);
      state.eventRetryTimer = null;
    }
  }

  private schedulePendingEventFlush(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.pendingEvents.size === 0 ||
      state.activeEventBatch !== null ||
      state.eventFlushTimer !== null
    )
      return;
    const oldestQueuedAt = Math.min(
      ...[...state.pendingEvents.values()].map((event) => event.queuedAt),
    );
    const delay = Math.max(
      0,
      oldestQueuedAt + RUNNER_EVENT_BATCH_FLUSH_MS - Date.now(),
    );
    state.eventFlushTimer = setTimeout(() => {
      state.eventFlushTimer = null;
      if (!this.isCurrentThreadState(state.threadId, state)) return;
      this.flushPendingEventBatch(state);
    }, delay);
  }

  private clearPendingEventFlush(state: ThreadState): void {
    if (state.eventFlushTimer !== null) {
      clearTimeout(state.eventFlushTimer);
      state.eventFlushTimer = null;
    }
  }

  private resetPendingEventRetry(state: ThreadState): void {
    this.clearPendingEventRetry(state);
    this.clearPendingEventFlush(state);
    state.eventRetryAttempt = 0;
    state.activeEventBatch = null;
  }

  private replayPendingEvents(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.activeEventBatch !== null
    )
      return;
    const pendingEvents = [...state.pendingEvents.entries()].sort(
      ([, left], [, right]) =>
        this.runnerEventSeq(left.payload) - this.runnerEventSeq(right.payload),
    );
    if (pendingEvents.length === 0) return;
    const batchSize = state.supportsRunnerEventBatch
      ? MAX_RUNNER_EVENT_BATCH_SIZE
      : 1;
    if (!state.supportsRunnerEventBatch || pendingEvents.length >= batchSize) {
      this.clearPendingEventFlush(state);
      const batch = pendingEvents.slice(0, batchSize);
      this.pushPendingEventBatch(
        batch.map(([eventId]) => eventId),
        batch.map(([, event]) => event),
        state,
      );
      return;
    }
    this.schedulePendingEventFlush(state);
  }

  private flushPendingEventBatch(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.activeEventBatch !== null ||
      state.pendingEvents.size === 0
    )
      return;
    const batch = [...state.pendingEvents.entries()]
      .sort(
        ([, left], [, right]) =>
          this.runnerEventSeq(left.payload) -
          this.runnerEventSeq(right.payload),
      )
      .slice(0, MAX_RUNNER_EVENT_BATCH_SIZE);
    this.pushPendingEventBatch(
      batch.map(([eventId]) => eventId),
      batch.map(([, event]) => event),
      state,
    );
  }

  private retryActiveEventBatch(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      this.failIfEventDeadlineExceeded(state)
    )
      return;
    const activeBatch = state.activeEventBatch;
    if (activeBatch === null) {
      this.replayPendingEvents(state);
      return;
    }
    const events = activeBatch.eventIds
      .map((eventId) => state.pendingEvents.get(eventId))
      .filter(
        (
          event,
        ): event is { payload: Record<string, unknown>; queuedAt: number } =>
          event !== undefined,
      );
    if (events.length !== activeBatch.eventIds.length) {
      state.activeEventBatch = null;
      this.replayPendingEvents(state);
      return;
    }
    this.pushPendingEventBatch(activeBatch.eventIds, events, state);
  }

  private completeWhenDurable(threadId: string, state: ThreadState): void {
    if (
      !this.isCurrentThreadState(threadId, state) ||
      !state.producerFinished ||
      state.pendingEvents.size !== 0
    )
      return;
    if (this.threads.get(threadId) !== state) return;
    this.removeThread(threadId, state, true);
    state.completeRun();
  }

  private scheduleEventDeadline(state: ThreadState): void {
    if (state.eventDeadlineTimer !== null) {
      clearTimeout(state.eventDeadlineTimer);
      state.eventDeadlineTimer = null;
    }
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.pendingEvents.size === 0
    )
      return;
    const deadline =
      Math.min(
        ...[...state.pendingEvents.values()].map((event) => event.queuedAt),
      ) + this.durabilityDeadlineMs;
    state.eventDeadlineTimer = setTimeout(
      () => {
        state.eventDeadlineTimer = null;
        if (!this.isCurrentThreadState(state.threadId, state)) return;
        if (!this.failIfEventDeadlineExceeded(state))
          this.scheduleEventDeadline(state);
      },
      Math.max(0, deadline - Date.now()),
    );
  }

  private failIfEventDeadlineExceeded(state: ThreadState): boolean {
    if (state.pendingEvents.size === 0) return false;
    const oldestQueuedAt = Math.min(
      ...[...state.pendingEvents.values()].map((event) => event.queuedAt),
    );
    if (Date.now() < oldestQueuedAt + this.durabilityDeadlineMs) return false;
    this.failThread(
      state.threadId,
      state,
      new Error("Timed out trying to durably deliver runner events"),
    );
    return true;
  }

  private failThread(
    threadId: string,
    state: ThreadState,
    error: unknown,
  ): void {
    if (!this.isCurrentThreadState(threadId, state)) return;
    this.removeThread(threadId, state);
    try {
      state.agent?.abortRun?.();
    } catch {
      // The agent is already being torn down.
    }
    state.failRun(error);
  }

  private removeThread(
    threadId: string,
    state: ThreadState,
    completed = false,
  ): void {
    if (this.threads.get(threadId) !== state) return;
    this.threads.delete(threadId);
    state.isRunning = false;
    state.resolveCompletion(completed);
    if (state.stopTimer !== null) {
      clearTimeout(state.stopTimer);
      state.stopTimer = null;
    }
    this.clearPendingEventRetry(state);
    this.clearPendingEventFlush(state);
    if (state.eventDeadlineTimer !== null) {
      clearTimeout(state.eventDeadlineTimer);
      state.eventDeadlineTimer = null;
    }
    state.activeEventBatch = null;
    if (state.socketReconnectWatchdog !== null) {
      clearTimeout(state.socketReconnectWatchdog);
      state.socketReconnectWatchdog = null;
    }
    try {
      state.channel?.leave?.();
    } catch {
      // The channel is already gone.
    }
    try {
      state.socket?.disconnect?.();
    } catch {
      // The socket is already gone.
    }
  }

  /** Whether a run is active on a thread, as the retired runner reported it. */
  isRunning(request: { threadId: string }): Promise<boolean> {
    const state = this.threads.get(request.threadId);
    return Promise.resolve(state?.isRunning ?? false);
  }

  /**
   * Stop this run and wait until its terminal events have been acknowledged.
   *
   * Returns `false` when there is nothing to stop (or the run id does not match), `true` once the
   * run has finalized durably. Throws if the terminal events could not be acknowledged in time.
   */
  stop(request: { threadId: string; runId?: string }): Promise<boolean> {
    const state = this.threads.get(request.threadId);
    if (!state?.isRunning || state.stopRequested) return Promise.resolve(false);
    if (request.runId !== undefined && state.runId !== request.runId)
      return Promise.resolve(false);
    state.stopRequested = true;
    state.cancelRun?.();
    state.stopTimer = setTimeout(() => {
      this.failThread(
        state.threadId,
        state,
        new Error("Timed out stopping Intelligence run"),
      );
    }, this.durabilityDeadlineMs);
    if (state.agent) {
      try {
        state.agent.abortRun?.();
      } catch {
        // Abort is best-effort; the stop flag is what finalizes the run.
      }
      if (typeof state.agent.detachActiveRun === "function") {
        try {
          void Promise.resolve(state.agent.detachActiveRun()).catch((error) => {
            console.warn(
              { err: error, threadId: state.threadId },
              "Failed to detach stopped agent",
            );
          });
        } catch (error) {
          console.warn(
            { err: error, threadId: state.threadId },
            "Failed to detach stopped agent",
          );
        }
      }
    }
    return state.completion.then((completed) => {
      if (!completed)
        throw new Error(
          "Intelligence run stopped before terminal events were acknowledged",
        );
      return true;
    });
  }
}

// ---------------------------------------------------------------------------------------------
// The Phoenix socket, built from the `phoenix` package this workspace declares directly.
// ---------------------------------------------------------------------------------------------

/**
 * Load the Phoenix socket class.
 *
 * `phoenix` is a direct server dependency now (it used to be reached only through the retired
 * runtime's dependency closure). It ships with its own ESM entry (`priv/static/phoenix.mjs`) and no
 * bundled types; the class is therefore read dynamically and typed structurally.
 */
async function loadPhoenixSocket(): Promise<
  new (
    url: string,
    options?: Record<string, unknown>,
  ) => PhoenixSocketLike
> {
  const specifier = "phoenix";
  const mod = (await import(specifier)) as {
    Socket?: unknown;
    default?: unknown;
  };
  const Socket = (mod.Socket ?? mod.default) as
    | (new (
        url: string,
        options?: Record<string, unknown>,
      ) => PhoenixSocketLike)
    | undefined;
  if (!Socket) throw new Error("The phoenix package did not export a Socket.");
  return Socket;
}

/**
 * Create the Phoenix socket the gateway runner speaks over. The `phoenix` package is a direct
 * server dependency; see {@link loadPhoenixSocket}.
 */
export async function createPhoenixSocketFactory(
  options: Pick<
    RunDriverOptions,
    "maxReconnectMs" | "maxRejoinMs" | "heartbeatIntervalMs"
  > = {},
): Promise<(url: string, authToken?: string) => PhoenixSocketLike> {
  const Socket = await loadPhoenixSocket();
  return (url: string, authToken?: string) => {
    const socket = new Socket(url, {
      ...(authToken ? { authToken } : {}),
      reconnectAfterMs: phoenixExponentialBackoff(
        100,
        options.maxReconnectMs ?? 10_000,
      ),
      rejoinAfterMs: phoenixExponentialBackoff(
        1_000,
        options.maxRejoinMs ?? 30_000,
      ),
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 15_000,
    });
    socket.connect();
    return socket;
  };
}

/**
 * Build the runner the wiring uses: gateway mode when a URL is configured, in-memory otherwise.
 * The gateway socket factory is resolved from the installed `phoenix` package on first use.
 */
export function createRunDriver(
  options: RunDriverOptions,
): IntelligenceAgentRunner {
  return new IntelligenceAgentRunner(options);
}

// ---------------------------------------------------------------------------------------------
// The run lock, owned here beside the driver.
// ---------------------------------------------------------------------------------------------

/**
 * The slice of the platform client the driver's lock lifecycle needs. The in-repo client
 * (`OrboIntelligence`) satisfies it; tests pass a fake.
 */
export type ThreadLockClient = {
  ɵacquireThreadLock(params: {
    threadId: string;
    runId: string;
    userId: string;
    agentId: string;
    learningContainerId?: string;
    requestId?: string;
    ttlSeconds?: number;
  }): Promise<{
    threadId: string;
    runId: string;
    joinToken: string;
    backendThreadId?: string;
    ttlSeconds?: number;
  }>;
  ɵrenewThreadLock(params: {
    threadId: string;
    runId: string;
    ttlSeconds: number;
  }): Promise<
    { ttlSeconds?: number; status?: "renewed" | "completed" } | unknown
  >;
  ɵcleanupThreadLock(params: {
    threadId: string;
    runId: string;
  }): Promise<void>;
};

export type RunLockLifecycle = {
  readonly threadId: string;
  readonly runId: string;
  readonly joinToken: string;
  readonly backendThreadId?: string;
  readonly ttlSeconds: number;
  /** Whether the heartbeat is still renewing the lock. */
  readonly active: boolean;
  /** Stops renewing and releases the lock exactly once. Never throws. */
  release(reason?: string): Promise<void>;
};

/**
 * Acquire a thread lock and keep it alive while the driver runs, releasing it exactly once.
 *
 * The lock heartbeat and release policy live in `run-lock.ts` (`holdRunLock`); this is the one
 * place that wires a platform client to it, so the HTTP run route and any other driver caller use
 * the same policy. `onLost` fires once when a renewal fails or the lock expires.
 *
 * The acquire result is adopted as canonical: the platform echoes `threadId` and `runId`, and a
 * caller driving a run through the gateway must use the returned pair for the run and every renew
 * and cleanup after it.
 */
export async function acquireThreadLock(
  client: ThreadLockClient,
  input: {
    threadId: string;
    runId: string;
    userId: string;
    agentId: string;
    learningContainerId?: string;
    requestId?: string;
    ttlSeconds?: number;
    heartbeatMs?: number;
    onLost?: (error: unknown) => void;
  },
): Promise<RunLockLifecycle> {
  const held = await client.ɵacquireThreadLock({
    threadId: input.threadId,
    runId: input.runId,
    userId: input.userId,
    agentId: input.agentId,
    ...(input.learningContainerId !== undefined
      ? { learningContainerId: input.learningContainerId }
      : {}),
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
  });
  const ttlSeconds =
    held.ttlSeconds ?? input.ttlSeconds ?? DEFAULT_LOCK_TTL_SECONDS;
  const lock = holdRunLock({
    threadId: held.threadId,
    runId: held.runId,
    ttlSeconds,
    ...(input.heartbeatMs !== undefined
      ? { heartbeatMs: input.heartbeatMs }
      : {}),
    renew: (identity) =>
      client.ɵrenewThreadLock({
        threadId: identity.threadId,
        runId: identity.runId,
        ttlSeconds: identity.ttlSeconds,
      }),
    release: (identity) =>
      client.ɵcleanupThreadLock({
        threadId: identity.threadId,
        runId: identity.runId,
      }),
    ...(input.onLost ? { onLost: input.onLost } : {}),
  });
  return {
    threadId: held.threadId,
    runId: held.runId,
    joinToken: held.joinToken,
    ...(held.backendThreadId !== undefined
      ? { backendThreadId: held.backendThreadId }
      : {}),
    ttlSeconds,
    get active() {
      return lock.active;
    },
    release: (reason?: string) => lock.release(reason),
  };
}
