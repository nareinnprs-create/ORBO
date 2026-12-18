/**
 * Wave 3 module 8 — runtime-http.
 *
 * Self-owned HTTP surface for the Intelligence-mode copilot runtime, replacing the retired
 * third-party runtime's Hono/fetch handler. Routes match the multi-route wire contract the browser
 * and app already speak under `/api/copilotkit` (plus the single-route envelope the old client
 * negotiates): info, agent run/connect/stop/suggest, threads, memories, inspector, annotate,
 * trajectory connect, transcribe and debug events.
 *
 * The run route is implemented here too (module 5's headless-run-driver supplies the runner and
 * lock primitives; module 6's agent-loop supplies the agent execution). Until those land, a run
 * request resolves the user, creates the thread, takes the thread lock, and drives the runner —
 * the same sequence the retired handler ran.
 */
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { Hono } from "hono";
import type { ThreadSummary } from "./thread-store";
import { type OrboIntelligence, ThreadStoreRequestError } from "./thread-store";

export type IdentifyUser = (
  request: Request,
) => Promise<{ id: string; name: string }>;

export type EventStream = {
  subscribe(observer: {
    next: (event: BaseEvent) => void;
    error: (error: unknown) => void;
    complete: () => void;
  }): unknown;
};

export type RunRequest = {
  threadId: string;
  agent: { runAgent?: unknown; run?: (input: RunAgentInput) => EventStream };
  input: RunAgentInput;
  persistedInputMessages?: Message[];
};

export type RuntimeRunner = {
  run(request: RunRequest): EventStream;
  stop(request: {
    threadId: string;
    runId?: string;
  }): Promise<boolean | undefined>;
};

export type RuntimeAgents = (
  request: Request,
) => Promise<Record<string, AgentLike>>;

export type AgentLike = {
  clone(): AgentLike;
  run(input: RunAgentInput): EventStream;
  abortRun?(): void;
  setMessages?(messages: Message[]): void;
  setState?(state: unknown): void;
  threadId?: string;
  agentId?: string;
};

export type RuntimeHttpOptions = {
  basePath?: string;
  identifyUser: IdentifyUser;
  intelligence: OrboIntelligence;
  agents: RuntimeAgents;
  runner: RuntimeRunner;
  /** Optional transcription handler, kept as a seam for module 5's wiring. */
  transcribe?: (request: Request) => Promise<Response>;
  /** Optional thread-name generator for newly created threads (best-effort). */
  generateThreadName?: (input: {
    request: Request;
    agentId: string;
    input: RunAgentInput;
    thread: ThreadSummary;
    userId: string;
  }) => Promise<void>;
  /** Learning container selector, if configured. */
  learningContainerId?: () => string | undefined;
  /** Whether memory routes are exposed (defaults to false, as before). */
  exposeMemoryRoutes?: boolean;
};

type Route =
  | { method: "info" }
  | { method: "inspector/metadata" }
  | { method: "inspector/learning" }
  | { method: "transcribe" }
  | { method: "cpk-debug-events" }
  | { method: "agent/run"; agentId: string }
  | { method: "agent/suggest"; agentId: string }
  | { method: "agent/connect"; agentId: string }
  | { method: "agent/stop"; agentId: string; threadId: string }
  | { method: "trajectory/connect"; trajectoryId: string }
  | { method: "threads/list" }
  | { method: "threads/clear" }
  | { method: "threads/subscribe" }
  | { method: "threads/update"; threadId: string }
  | { method: "threads/archive"; threadId: string }
  | { method: "threads/messages"; threadId: string }
  | { method: "threads/events"; threadId: string }
  | { method: "threads/state"; threadId: string }
  | { method: "memories/list" }
  | { method: "memories/recall" }
  | { method: "memories/subscribe" }
  | { method: "memories/mutate"; memoryId: string }
  | { method: "annotate" };

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Match a request pathname against the runtime's route patterns, like the old router. */
export function matchRuntimeRoute(
  pathname: string,
  basePath: string,
): Route | null {
  let remainder = pathname;
  if (basePath) {
    const normalized =
      basePath.length > 1 && basePath.endsWith("/")
        ? basePath.slice(0, -1)
        : basePath;
    if (normalized === "/") remainder = pathname;
    else if (pathname.startsWith(normalized)) {
      const after = pathname.slice(normalized.length);
      if (after.length > 0 && !after.startsWith("/")) return null;
      remainder = after || "/";
    } else return null;
  }
  const segments = remainder.split("/").filter(Boolean);
  const len = segments.length;
  const last = segments[len - 1];
  if (last === "info") return { method: "info" };
  if (last === "inspector-metadata") return { method: "inspector/metadata" };
  if (last === "inspector-learning") return { method: "inspector/learning" };
  if (last === "transcribe") return { method: "transcribe" };
  if (last === "cpk-debug-events") return { method: "cpk-debug-events" };
  if (len >= 3 && segments[len - 3] === "agent" && last === "run") {
    const agentId = decode(segments[len - 2] ?? "");
    return agentId ? { method: "agent/run", agentId } : null;
  }
  if (len >= 3 && segments[len - 3] === "agent" && last === "suggest") {
    const agentId = decode(segments[len - 2] ?? "");
    return agentId ? { method: "agent/suggest", agentId } : null;
  }
  if (len >= 3 && segments[len - 3] === "agent" && last === "connect") {
    const agentId = decode(segments[len - 2] ?? "");
    return agentId ? { method: "agent/connect", agentId } : null;
  }
  if (len >= 3 && segments[len - 3] === "trajectory" && last === "connect") {
    const trajectoryId = decode(segments[len - 2] ?? "");
    return trajectoryId ? { method: "trajectory/connect", trajectoryId } : null;
  }
  if (
    len >= 4 &&
    segments[len - 4] === "agent" &&
    segments[len - 2] === "stop"
  ) {
    const agentId = decode(segments[len - 3] ?? "");
    const threadId = decode(segments[len - 1] ?? "");
    return agentId && threadId
      ? { method: "agent/stop", agentId, threadId }
      : null;
  }
  if (len >= 2 && segments[len - 2] === "threads" && last === "subscribe")
    return { method: "threads/subscribe" };
  if (len >= 3 && segments[len - 3] === "threads" && last === "messages") {
    const threadId = decode(segments[len - 2] ?? "");
    return threadId ? { method: "threads/messages", threadId } : null;
  }
  if (len >= 3 && segments[len - 3] === "threads" && last === "events") {
    const threadId = decode(segments[len - 2] ?? "");
    return threadId ? { method: "threads/events", threadId } : null;
  }
  if (len >= 3 && segments[len - 3] === "threads" && last === "state") {
    const threadId = decode(segments[len - 2] ?? "");
    return threadId ? { method: "threads/state", threadId } : null;
  }
  if (len >= 3 && segments[len - 3] === "threads" && last === "archive") {
    const threadId = decode(segments[len - 2] ?? "");
    return threadId ? { method: "threads/archive", threadId } : null;
  }
  if (len >= 2 && segments[len - 2] === "threads" && last === "clear")
    return { method: "threads/clear" };
  if (
    len >= 2 &&
    segments[len - 2] === "threads" &&
    last !== "subscribe" &&
    last !== "clear"
  ) {
    const threadId = decode(segments[len - 1] ?? "");
    return threadId ? { method: "threads/update", threadId } : null;
  }
  if (len >= 1 && last === "threads") return { method: "threads/list" };
  if (len >= 2 && segments[len - 2] === "memories" && last === "recall")
    return { method: "memories/recall" };
  if (len >= 2 && segments[len - 2] === "memories" && last === "subscribe")
    return { method: "memories/subscribe" };
  if (len >= 2 && segments[len - 2] === "memories" && last !== "subscribe") {
    const memoryId = decode(segments[len - 1] ?? "");
    return memoryId ? { method: "memories/mutate", memoryId } : null;
  }
  if (len >= 1 && last === "memories") return { method: "memories/list" };
  if (len >= 1 && last === "annotate") return { method: "annotate" };
  return null;
}

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function errorJson(message: string, status: number): Response {
  return json({ error: message }, status);
}

const SAFE_ID = /^[\w.@:=-]+$/;
function isValidIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    SAFE_ID.test(value)
  );
}

function platformStatus(error: unknown): number | undefined {
  if (error instanceof ThreadStoreRequestError) return error.status;
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

/** Map a platform error onto a response: forward client-actionable 4xx (not 401), else 502. */
function platformErrorResponse(error: unknown, message: string): Response {
  if (error instanceof ThreadStoreRequestError) {
    const status = error.status;
    if (
      Number.isInteger(status) &&
      status >= 400 &&
      status <= 499 &&
      status !== 401
    )
      return errorJson(message, status);
    return errorJson(message, 502);
  }
  return errorJson(message, 500);
}

function validateMethod(request: Request, route: Route): Response | null {
  const method = request.method.toUpperCase();
  const getOnly = new Set([
    "info",
    "inspector/metadata",
    "inspector/learning",
    "threads/list",
    "threads/messages",
    "threads/events",
    "threads/state",
    "cpk-debug-events",
  ]);
  if (getOnly.has(route.method)) {
    return method === "GET"
      ? null
      : json({ error: "Method not allowed" }, 405, { Allow: "GET" });
  }
  if (route.method === "memories/list") {
    return method === "GET" || method === "POST"
      ? null
      : json({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
  }
  if (route.method === "memories/mutate") {
    return method === "PATCH" || method === "DELETE"
      ? null
      : json({ error: "Method not allowed" }, 405, { Allow: "PATCH, DELETE" });
  }
  if (route.method === "memories/recall") {
    return method === "POST"
      ? null
      : json({ error: "Method not allowed" }, 405, { Allow: "POST" });
  }
  if (route.method === "threads/update") {
    return method === "PATCH" || method === "DELETE"
      ? null
      : json({ error: "Method not allowed" }, 405, { Allow: "PATCH, DELETE" });
  }
  return method === "POST"
    ? null
    : json({ error: "Method not allowed" }, 405, { Allow: "POST" });
}

export function createRuntimeHttpHandler(options: RuntimeHttpOptions) {
  const basePath = options.basePath ?? "/api/copilotkit";
  const { intelligence } = options;

  const resolveUser = async (
    request: Request,
  ): Promise<{ id: string; name: string } | Response> => {
    try {
      const user = await options.identifyUser(request);
      if (!isValidIdentifier(user?.id))
        return errorJson("identifyUser must return a valid user id", 400);
      const hasName =
        typeof user?.name === "string" && user.name.trim().length > 0;
      if (!hasName)
        return errorJson("identifyUser must return a valid user name", 400);
      return { id: user.id, name: user.name };
    } catch (error) {
      console.error("Error identifying user:", error);
      return errorJson("Failed to identify user", 500);
    }
  };

  const parseRunInput = async (
    request: Request,
  ): Promise<RunAgentInput | Response> => {
    try {
      const body = await request.json();
      return RunAgentInputSchema.parse(body) as RunAgentInput;
    } catch (error) {
      return json(
        {
          error: "Invalid request body",
          details: error instanceof Error ? error.message : String(error),
        },
        400,
      );
    }
  };

  const agentsFor = async (
    request: Request,
  ): Promise<Record<string, AgentLike> | Response> => {
    try {
      return await options.agents(request);
    } catch (error) {
      console.error("Error resolving agents:", error);
      return errorJson("Failed to resolve agents", 500);
    }
  };

  const cloneAgent = async (
    request: Request,
    agentId: string,
  ): Promise<AgentLike | Response> => {
    const agents = await agentsFor(request);
    if (agents instanceof Response) return agents;
    const agent = agents[agentId];
    if (!agent)
      return json(
        {
          error: "Agent not found",
          message: `Agent '${agentId}' does not exist`,
        },
        404,
      );
    return agent.clone();
  };

  const learningContainerFor = async (input: {
    threadId: string;
    agentId: string;
    userId: string;
  }): Promise<string | undefined> => {
    const selector = intelligence.ɵgetLearningContainerId();
    if (selector) {
      const selected = await selector({
        agentId: input.agentId,
        input: { threadId: input.threadId },
        user: { id: input.userId },
      });
      return selected;
    }
    return options.learningContainerId?.();
  };

  const runAgent = async (
    request: Request,
    agentId: string,
  ): Promise<Response> => {
    const agent = await cloneAgent(request, agentId);
    if (agent instanceof Response) return agent;
    agent.agentId = agentId;
    const input = await parseRunInput(request);
    if (input instanceof Response) return input;
    const user = await resolveUser(request);
    if (user instanceof Response) return user;
    let learningContainerId: string | undefined;
    try {
      learningContainerId = await learningContainerFor({
        threadId: input.threadId,
        agentId,
        userId: user.id,
      });
    } catch (error) {
      console.error("Failed to resolve Learning Container:", error);
      return errorJson("Failed to resolve Learning Container", 500);
    }
    let thread: ThreadSummary;
    try {
      const initialized = await intelligence.getOrCreateThread({
        threadId: input.threadId,
        userId: user.id,
        agentId,
        ...(learningContainerId !== undefined ? { learningContainerId } : {}),
      });
      thread = initialized.thread;
      if (initialized.created && options.generateThreadName) {
        void options
          .generateThreadName({
            request,
            agentId,
            input,
            thread,
            userId: user.id,
          })
          .catch((error) =>
            console.error("Failed to generate thread name:", error),
          );
      }
    } catch (error) {
      console.error("Failed to get or create thread:", error);
      const status = platformStatus(error);
      return errorJson(
        "Failed to initialize thread",
        status !== undefined && status >= 400 && status < 500 ? status : 502,
      );
    }
    let held: {
      threadId: string;
      runId: string;
      joinToken: string;
      backendThreadId?: string;
      ttlSeconds?: number;
    };
    try {
      held = await intelligence.ɵacquireThreadLock({
        supportsBackendThreadId: true,
        threadId: input.threadId,
        runId: input.runId,
        userId: user.id,
        agentId,
        ...(learningContainerId !== undefined ? { learningContainerId } : {}),
        ...(input.forwardedProps &&
        typeof input.forwardedProps === "object" &&
        "__copilotkitRequestId" in input.forwardedProps
          ? {
              requestId: String(
                (input.forwardedProps as Record<string, unknown>)
                  .__copilotkitRequestId,
              ),
            }
          : {}),
      });
    } catch (error) {
      console.error("Thread lock denied:", error);
      const status = platformStatus(error);
      return errorJson("Thread lock denied", status === 409 ? 409 : 502);
    }
    const canonicalThreadId = held.threadId;
    const canonicalRunId = held.runId;
    const canonicalInput = {
      ...input,
      threadId: canonicalThreadId,
      runId: canonicalRunId,
    };
    let persistedInputMessages: Message[] | undefined;
    if (Array.isArray(input.messages)) {
      try {
        const historic = new Set(
          await intelligence.ɵgetThreadMessageIds({
            threadId: canonicalThreadId,
            userId: user.id,
          }),
        );
        persistedInputMessages = input.messages.filter(
          (message) => !historic.has(message.id),
        );
      } catch (error) {
        console.error("Thread history lookup failed:", error);
        await intelligence
          .ɵcleanupThreadLock({
            threadId: canonicalThreadId,
            runId: canonicalRunId,
          })
          .catch(() => {});
        return errorJson("Thread history lookup failed", 502);
      }
    }
    const ttlSeconds = held.ttlSeconds ?? 20;
    const heartbeat = setInterval(
      () => {
        void intelligence
          .ɵrenewThreadLock({
            threadId: canonicalThreadId,
            runId: canonicalRunId,
            ttlSeconds,
          })
          .then(
            (response) => {
              if (response?.status === "completed") clearInterval(heartbeat);
            },
            (error) => {
              console.error("Failed to renew thread lock:", error);
              clearInterval(heartbeat);
              agent.abortRun?.();
            },
          );
      },
      Math.max(1_000, ttlSeconds * 750),
    );
    heartbeat.unref?.();

    agent.setMessages?.(input.messages);
    agent.setState?.(input.state);
    agent.threadId = canonicalThreadId;

    let cleanup: Promise<void> | undefined;
    const cleanupLock = (reason: string) => {
      cleanup ??= intelligence
        .ɵcleanupThreadLock({
          threadId: canonicalThreadId,
          runId: canonicalRunId,
        })
        .catch((error) =>
          console.error("Failed to cleanup thread lock:", reason, error),
        );
      return cleanup;
    };

    let runStarted = false;
    let startupError: string | undefined;
    try {
      const events = options.runner.run({
        threadId: canonicalThreadId,
        agent: {
          run: (agentInput: RunAgentInput) => agent.run(agentInput),
          runAgent: (agent as { runAgent?: unknown }).runAgent,
        },
        input: canonicalInput,
        ...(persistedInputMessages !== undefined
          ? { persistedInputMessages }
          : {}),
      });
      events.subscribe({
        next: (event) => {
          if (event.type === EventType.RUN_STARTED) runStarted = true;
          if (event.type === EventType.RUN_ERROR && !runStarted) {
            startupError =
              "message" in event && typeof event.message === "string"
                ? event.message
                : "Runner failed before the run started";
            clearInterval(heartbeat);
            void cleanupLock("runner-start-failed");
          }
        },
        error: (error) => {
          clearInterval(heartbeat);
          if (!runStarted) {
            startupError =
              error instanceof Error ? error.message : String(error);
            void cleanupLock("runner-start-error");
          } else void cleanupLock("runner-error");
          console.error("Error running agent:", error);
        },
        complete: () => {
          clearInterval(heartbeat);
          void cleanupLock("runner-complete");
        },
      });
    } catch (error) {
      clearInterval(heartbeat);
      await cleanupLock("runner-start-threw");
      return json(
        {
          error: "Failed to start runner",
          message: error instanceof Error ? error.message : String(error),
        },
        502,
      );
    }
    if (startupError) {
      await cleanupLock("runner-start-failed");
      return json(
        { error: "Failed to start runner", message: startupError },
        502,
      );
    }
    return json(
      {
        threadId: canonicalThreadId,
        runId: canonicalRunId,
        joinToken: held.joinToken,
        realtime: {
          clientUrl: intelligence.ɵgetClientWsUrl(),
          topic: `thread:${canonicalThreadId}`,
        },
      },
      200,
      { "Cache-Control": "no-cache" },
    );
  };

  const dispatch = async (
    request: Request,
    route: Route,
  ): Promise<Response> => {
    switch (route.method) {
      case "info": {
        const agents = await agentsFor(request);
        if (agents instanceof Response) return agents;
        const entries: Record<string, unknown> = {};
        for (const [name, agent] of Object.entries(agents)) {
          let capabilities: unknown;
          try {
            const getter = (
              agent as { getCapabilities?: () => Promise<unknown> }
            ).getCapabilities;
            capabilities = getter ? await getter.call(agent) : undefined;
          } catch {
            capabilities = undefined;
          }
          entries[name] = {
            name,
            description: (agent as { description?: string }).description,
            className: agent.constructor?.name,
            ...(capabilities ? { capabilities } : {}),
          };
        }
        let runtimeEntitlements: unknown;
        try {
          runtimeEntitlements = await intelligence.getRuntimeEntitlements();
        } catch (error) {
          runtimeEntitlements =
            error instanceof ThreadStoreRequestError &&
            error.retryable === false
              ? {
                  status: "misconfigured",
                  error: {
                    code: "runtime_entitlements_misconfigured",
                    message: "Runtime entitlement lookup is misconfigured",
                    retryable: false,
                  },
                }
              : {
                  status: "unavailable",
                  error: {
                    code: "runtime_entitlements_unavailable",
                    message: "Runtime entitlement lookup failed",
                    retryable: true,
                  },
                };
        }
        return json({
          version: "1.83.0",
          agents: entries,
          audioFileTranscriptionEnabled: false,
          mode: "intelligence",
          threadEndpoints: {
            list: true,
            inspect: true,
            mutations: true,
            realtimeMetadata: true,
          },
          suggestions: true,
          intelligence: { wsUrl: intelligence.ɵgetClientWsUrl() },
          inspectorMetadata: true,
          ...(intelligence.ɵgetLearningContainerId() !== undefined ||
          options.learningContainerId
            ? { inspectorLearning: true }
            : {}),
          a2uiEnabled: false,
          openGenerativeUIEnabled: false,
          licenseStatus: "none",
          runtimeEntitlements,
          telemetryDisabled:
            process.env.ORBO_TELEMETRY_DISABLED === "1" ||
            process.env.DO_NOT_TRACK === "1",
        });
      }
      case "inspector/metadata": {
        try {
          const metadata = await intelligence.getInspectorMetadata();
          if (metadata === undefined)
            return new Response(null, {
              status: 204,
              headers: { "Cache-Control": "no-store, private" },
            });
          return json(metadata, 200, { "Cache-Control": "no-store, private" });
        } catch {
          return new Response(null, {
            status: 204,
            headers: { "Cache-Control": "no-store, private" },
          });
        }
      }
      case "inspector/learning": {
        if (
          intelligence.ɵgetLearningContainerId() === undefined &&
          !options.learningContainerId
        )
          return errorJson("Not found", 404);
        const user = await resolveUser(request);
        if (user instanceof Response) return user;
        const url = new URL(request.url);
        if (
          [...url.searchParams.keys()].some(
            (key) => !["agentId", "skillsPage", "insightsPage"].includes(key),
          )
        )
          return errorJson("Invalid Inspector Learning request", 400);
        const agentId = url.searchParams.get("agentId") ?? undefined;
        const page = (value: string | null) =>
          value === null ? undefined : Number(value);
        const skillsPage = page(url.searchParams.get("skillsPage"));
        const insightsPage = page(url.searchParams.get("insightsPage"));
        if (
          (agentId !== undefined && !isValidIdentifier(agentId)) ||
          (skillsPage !== undefined &&
            !(Number.isInteger(skillsPage) && skillsPage >= 1)) ||
          (insightsPage !== undefined &&
            !(Number.isInteger(insightsPage) && insightsPage >= 1))
        )
          return errorJson("Invalid Inspector Learning request", 400);
        try {
          const snapshot = await intelligence.getInspectorLearning({
            ...(agentId !== undefined ? { agentId } : {}),
            ...(skillsPage !== undefined ? { skillsPage } : {}),
            ...(insightsPage !== undefined ? { insightsPage } : {}),
            ...(options.learningContainerId?.() !== undefined
              ? { runtimeContainerId: options.learningContainerId() }
              : {}),
          });
          return json(snapshot, 200, { "Cache-Control": "no-store, private" });
        } catch (error) {
          if (error instanceof ThreadStoreRequestError && error.status === 404)
            return errorJson("Not found", 404);
          return errorJson(
            "Inspector Learning is temporarily unavailable",
            503,
          );
        }
      }
      case "cpk-debug-events":
        return errorJson("Not found", 404);
      case "transcribe":
        return options.transcribe
          ? options.transcribe(request)
          : errorJson("Not found", 404);
      case "agent/run":
        return runAgent(request, route.agentId);
      case "agent/connect": {
        const agent = await cloneAgent(request, route.agentId);
        if (agent instanceof Response) return agent;
        const input = await parseRunInput(request);
        if (input instanceof Response) return input;
        const user = await resolveUser(request);
        if (user instanceof Response) return user;
        try {
          const result = (await intelligence.ɵconnectThread({
            threadId: input.threadId,
            userId: user.id,
            agentId: route.agentId,
          })) as { threadId: string; joinToken: string; runId: string } | null;
          if (result === null) return new Response(null, { status: 204 });
          return json(
            {
              threadId: result.threadId,
              joinToken: result.joinToken,
              runId: result.runId,
              realtime: {
                clientUrl: intelligence.ɵgetClientWsUrl(),
                topic: `thread:${result.threadId}`,
              },
            },
            200,
            { "Cache-Control": "no-cache", Connection: "keep-alive" },
          );
        } catch (error) {
          const status = platformStatus(error);
          const message =
            error instanceof Error ? error.message : "Connect request failed";
          if (
            status === 400 ||
            status === 401 ||
            status === 403 ||
            status === 404 ||
            status === 409
          )
            return json({ error: "Connect request rejected", message }, status);
          return json(
            { error: "Connect request failed", message },
            status !== undefined ? status : 502,
          );
        }
      }
      case "agent/stop": {
        const raw = await request.text();
        let body: { runId?: string } = {};
        try {
          body = raw.trim() ? JSON.parse(raw) : {};
        } catch {
          return errorJson("Invalid stop request", 400);
        }
        if (typeof body !== "object" || body === null || Array.isArray(body))
          return errorJson("Invalid stop request", 400);
        if (Object.keys(body).some((key) => key !== "runId"))
          return errorJson("Invalid stop request", 400);
        if (
          "runId" in body &&
          (typeof body.runId !== "string" || !body.runId.trim())
        )
          return errorJson("Invalid runId", 400);
        const user = await resolveUser(request);
        if (user instanceof Response) return user;
        let stopThreadId = route.threadId;
        try {
          const thread = await intelligence.getThread({
            threadId: route.threadId,
            userId: user.id,
          });
          if (!thread || typeof thread.id !== "string" || !thread.id.trim())
            return errorJson("Invalid thread response", 502);
          if (thread.agentId !== undefined && thread.agentId !== route.agentId)
            return errorJson("Thread access denied", 403);
          stopThreadId = thread.id;
        } catch (error) {
          const status = platformStatus(error);
          return errorJson(
            "Thread access denied",
            status !== undefined && status >= 400 && status < 500
              ? status
              : 502,
          );
        }
        const agents = await agentsFor(request);
        if (agents instanceof Response) return agents;
        if (!agents[route.agentId])
          return json(
            {
              error: "Agent not found",
              message: `Agent '${route.agentId}' does not exist`,
            },
            404,
          );
        const stopped = await options.runner.stop({
          threadId: stopThreadId,
          ...(body.runId !== undefined ? { runId: body.runId } : {}),
        });
        if (!stopped)
          return json({
            stopped: false,
            message:
              body.runId === undefined
                ? `No active run for thread '${route.threadId}'.`
                : `Run '${body.runId}' is not the active run for thread '${route.threadId}'.`,
          });
        return json({
          stopped: true,
          interrupt: {
            type: EventType.RUN_ERROR,
            message: "Run stopped by user",
            code: "STOPPED",
          },
        });
      }
      case "agent/suggest": {
        const agent = await cloneAgent(request, route.agentId);
        if (agent instanceof Response) return agent;
        agent.agentId = route.agentId;
        const input = await parseRunInput(request);
        if (input instanceof Response) return input;
        agent.setMessages?.(input.messages);
        agent.setState?.(input.state);
        agent.threadId = input.threadId;
        return createSseResponse(request, agent.run(input));
      }
      case "trajectory/connect": {
        const user = await resolveUser(request);
        if (user instanceof Response) return user;
        try {
          const grant = await intelligence.ɵconnectTrajectory({
            trajectoryId: route.trajectoryId,
            user,
            signal: request.signal,
          });
          return json(grant, 200, { "Cache-Control": "no-store" });
        } catch (error) {
          return json(
            {
              code: "CONNECTION_FAILED",
              message:
                error instanceof Error
                  ? error.message
                  : "Could not connect to Intelligence",
            },
            502,
            { "Cache-Control": "no-store" },
          );
        }
      }
      case "threads/list": {
        const user = await resolveUser(request);
        if (user instanceof Response) return user;
        const url = new URL(request.url);
        const agentId = url.searchParams.get("agentId");
        if (!isValidIdentifier(agentId))
          return errorJson("Valid agentId query param is required", 400);
        try {
          const includeArchived =
            url.searchParams.get("includeArchived") === "true";
          const limit = url.searchParams.get("limit");
          const cursor = url.searchParams.get("cursor");
          return json(
            await intelligence.listThreads({
              userId: user.id,
              agentId,
              ...(includeArchived ? { includeArchived: true } : {}),
              ...(limit ? { limit: Number(limit) } : {}),
              ...(cursor ? { cursor } : {}),
            }),
          );
        } catch (error) {
          console.error("Error listing threads:", error);
          return errorJson("Failed to list threads", 500);
        }
      }
      case "threads/clear":
        return new Response(null, { status: 204 });
      case "threads/subscribe": {
        const user = await resolveUser(request);
        if (user instanceof Response) return user;
        try {
          const credentials = await intelligence.ɵsubscribeToThreads({
            userId: user.id,
          });
          return json({ joinToken: credentials.joinToken });
        } catch (error) {
          console.error("Error subscribing to threads:", error);
          return errorJson("Failed to subscribe to threads", 500);
        }
      }
      case "threads/update":
      case "threads/archive":
      case "threads/messages":
      case "threads/events":
      case "threads/state":
        return threadRoute(request, route);
      case "memories/list":
      case "memories/recall":
      case "memories/subscribe":
      case "memories/mutate":
        return memoryRoute(request, route);
      case "annotate": {
        const user = await resolveUser(request);
        if (user instanceof Response) return user;
        try {
          const body = (await request.json()) as Record<string, unknown>;
          const result = await intelligence.annotate({
            userId: user.id,
            threadId: String(body.threadId ?? ""),
            type: String(body.type ?? "user_action"),
            ...(body.payload !== undefined ? { payload: body.payload } : {}),
            ...(typeof body.occurredAt === "string"
              ? { occurredAt: body.occurredAt }
              : {}),
            ...(typeof body.clientEventId === "string"
              ? { clientEventId: body.clientEventId }
              : {}),
          });
          return json(result);
        } catch (error) {
          return platformErrorResponse(error, "Failed to annotate");
        }
      }
    }
  };

  const threadRoute = async (
    request: Request,
    route: Extract<
      Route,
      {
        method:
          | "threads/update"
          | "threads/archive"
          | "threads/messages"
          | "threads/events"
          | "threads/state";
      }
    >,
  ): Promise<Response> => {
    const user = await resolveUser(request);
    if (user instanceof Response) return user;
    if (route.method === "threads/messages") {
      try {
        return json(
          await intelligence.getThreadMessages({
            threadId: route.threadId,
            userId: user.id,
          }),
        );
      } catch (error) {
        return platformErrorResponse(error, "Failed to fetch thread messages");
      }
    }
    if (route.method === "threads/events" || route.method === "threads/state") {
      try {
        const thread = await intelligence.getThread({
          threadId: route.threadId,
          userId: user.id,
        });
        if (!thread || typeof thread.id !== "string" || !thread.id.trim())
          return errorJson("Invalid thread response", 502);
        if (route.method === "threads/events") {
          const data = (await intelligence.getThreadEvents({
            threadId: thread.id,
            userId: user.id,
          })) as { events?: unknown };
          return json({ events: data.events });
        }
        const data = (await intelligence.getThreadState({
          threadId: thread.id,
          userId: user.id,
        })) as { kind?: string; state?: unknown };
        return json({ state: data.kind === "snapshot" ? data.state : null });
      } catch (error) {
        return platformErrorResponse(
          error,
          route.method === "threads/events"
            ? "Failed to fetch thread events"
            : "Failed to fetch thread state",
        );
      }
    }
    // mutations: threads/update (PATCH) and threads/archive
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return errorJson("Invalid request body", 400);
    }
    const agentId = body.agentId;
    if (!isValidIdentifier(agentId))
      return errorJson("Valid agentId is required", 400);
    try {
      if (route.method === "threads/archive") {
        await intelligence.archiveThread({
          threadId: route.threadId,
          userId: user.id,
          agentId,
        });
        return json({ threadId: route.threadId, archived: true });
      }
      if (request.method.toUpperCase() === "DELETE") {
        await intelligence.deleteThread({
          threadId: route.threadId,
          userId: user.id,
          agentId,
        });
        return json({ threadId: route.threadId, deleted: true });
      }
      const updates: Record<string, unknown> = {};
      for (const key of ["name", "archived"])
        if (Object.hasOwn(body, key)) updates[key] = body[key];
      const thread = await intelligence.updateThread({
        threadId: route.threadId,
        userId: user.id,
        agentId,
        updates,
      });
      return json(thread);
    } catch (error) {
      console.error("Error mutating thread:", error);
      return errorJson("Failed to mutate thread", 500);
    }
  };

  const MEMORY_KINDS = new Set(["topical", "episodic", "operational"]);
  const MEMORY_SCOPES = new Set(["user", "project"]);
  const parseMemoryBody = (
    body: Record<string, unknown>,
  ): Record<string, unknown> | Response => {
    const { content, kind, scope, sourceThreadIds } = body;
    if (typeof content !== "string" || typeof kind !== "string")
      return errorJson("Memory requires string `content` and `kind`", 400);
    if (!MEMORY_KINDS.has(kind))
      return errorJson(
        "Memory `kind` must be one of: topical, episodic, operational",
        400,
      );
    if (scope !== undefined && typeof scope !== "string")
      return errorJson("Memory `scope` must be a string when provided", 400);
    if (typeof scope === "string" && !MEMORY_SCOPES.has(scope))
      return errorJson("Memory `scope` must be one of: user, project", 400);
    if (
      sourceThreadIds !== undefined &&
      (!Array.isArray(sourceThreadIds) ||
        !sourceThreadIds.every((id) => typeof id === "string"))
    )
      return errorJson(
        "Memory `sourceThreadIds` must be an array of strings when provided",
        400,
      );
    return {
      content,
      kind,
      ...(typeof scope === "string" ? { scope } : {}),
      ...(Array.isArray(sourceThreadIds) ? { sourceThreadIds } : {}),
    };
  };
  const parseRecallBody = (
    body: Record<string, unknown>,
  ): Record<string, unknown> | Response => {
    const { query, limit, scope } = body;
    const trimmed = typeof query === "string" ? query.trim() : query;
    if (typeof trimmed !== "string" || trimmed.length === 0)
      return errorJson("Recall requires a non-empty string `query`", 400);
    if (
      limit !== undefined &&
      !(typeof limit === "number" && Number.isInteger(limit) && limit > 0)
    )
      return errorJson("Recall `limit` must be a positive integer", 400);
    if (scope !== undefined && typeof scope !== "string")
      return errorJson("Recall `scope` must be a string when provided", 400);
    if (typeof scope === "string" && !MEMORY_SCOPES.has(scope))
      return errorJson("Recall `scope` must be one of: user, project", 400);
    return {
      query: trimmed,
      ...(typeof limit === "number" ? { limit } : {}),
      ...(typeof scope === "string" ? { scope } : {}),
    };
  };

  const memoryRoute = async (
    request: Request,
    route: Extract<
      Route,
      {
        method:
          | "memories/list"
          | "memories/recall"
          | "memories/subscribe"
          | "memories/mutate";
      }
    >,
  ): Promise<Response> => {
    if (!options.exposeMemoryRoutes) return errorJson("Not found", 404);
    const user = await resolveUser(request);
    if (user instanceof Response) return user;
    try {
      if (route.method === "memories/list") {
        if (request.method.toUpperCase() === "POST") {
          const body = (await request.json()) as Record<string, unknown>;
          const fields = parseMemoryBody(body);
          if (fields instanceof Response) return fields;
          return json(
            await intelligence.createMemory({
              userId: user.id,
              ...(fields as { content: string; kind: string }),
            }),
            201,
          );
        }
        const includeInvalidated =
          new URL(request.url).searchParams.get("includeInvalidated") ===
          "true";
        const data = await intelligence.listMemories({
          userId: user.id,
          ...(includeInvalidated ? { includeInvalidated: true } : {}),
        });
        if (!data || typeof data !== "object" || !Array.isArray(data.memories))
          return errorJson(
            "Memory platform returned an invalid list response",
            502,
          );
        return json(data);
      }
      if (route.method === "memories/recall") {
        const body = (await request.json()) as Record<string, unknown>;
        const fields = parseRecallBody(body);
        if (fields instanceof Response) return fields;
        const data = await intelligence.recallMemories({
          userId: user.id,
          ...(fields as { query: string }),
        });
        if (!data || typeof data !== "object" || !Array.isArray(data.memories))
          return errorJson(
            "Memory platform returned an invalid recall response",
            502,
          );
        return json(data);
      }
      if (route.method === "memories/subscribe") {
        const credentials = (await intelligence.ɵsubscribeToMemories({
          userId: user.id,
        })) as Record<string, unknown>;
        return json({
          ...(credentials.joinToken !== undefined
            ? { joinToken: credentials.joinToken }
            : {}),
          ...(credentials.joinCode !== undefined
            ? { joinCode: credentials.joinCode }
            : {}),
          ...(credentials.projectJoinToken !== undefined
            ? { projectJoinToken: credentials.projectJoinToken }
            : {}),
          ...(credentials.projectJoinCode !== undefined
            ? { projectJoinCode: credentials.projectJoinCode }
            : {}),
        });
      }
      // memories/mutate
      if (request.method.toUpperCase() === "DELETE") {
        await intelligence.removeMemory({
          userId: user.id,
          id: route.memoryId,
        });
        return new Response(null, { status: 204 });
      }
      const body = (await request.json()) as Record<string, unknown>;
      const fields = parseMemoryBody(body);
      if (fields instanceof Response) return fields;
      return json(
        await intelligence.updateMemory({
          userId: user.id,
          id: route.memoryId,
          ...(fields as { content: string; kind: string }),
        }),
      );
    } catch (error) {
      return platformErrorResponse(error, "Memory operation failed");
    }
  };

  const handler = async (request: Request): Promise<Response> => {
    const path = new URL(request.url, "http://localhost").pathname;
    const route = matchRuntimeRoute(path, basePath);
    if (!route) return errorJson("Not found", 404);
    const methodError = validateMethod(request, route);
    if (methodError) return methodError;
    try {
      return await dispatch(request, route);
    } catch (error) {
      console.error("Unhandled error in ORBO runtime handler:", error);
      return errorJson("internal_error", 500);
    }
  };
  return handler;
}

/** Mount the runtime onto a Hono app at `basePath`, the same shape the old handler had. */
export function mountRuntimeHttp(options: RuntimeHttpOptions): Hono {
  const basePath = options.basePath ?? "/api/copilotkit";
  const handler = createRuntimeHttpHandler(options);
  return new Hono()
    .basePath(basePath)
    .all("*", async (c) => handler(c.req.raw));
}

/** Minimal SSE response for `/suggest`: AG-UI events as `text/event-stream`. */
function createSseResponse(request: Request, events: EventStream): Response {
  const encoder = new TextEncoder();
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  events.subscribe({
    next: (event) => {
      if (request.signal.aborted) return;
      void writer
        .write(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        .catch(() => {});
    },
    error: () => {
      void writer.close().catch(() => {});
    },
    complete: () => {
      void writer.close().catch(() => {});
    },
  });
  request.signal.addEventListener("abort", () => {
    void writer.close().catch(() => {});
  });
  return new Response(stream.readable, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
