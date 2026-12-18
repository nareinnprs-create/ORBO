/**
 * Wave 3 module 3 — thread-store.
 *
 * Self-owned replacement for the Intelligence platform client surface the retired third-party
 * runtime provided: threads, messages, locks, memories, lifecycle listeners and the two URLs the
 * realtime planes are derived from. The wire shapes are the platform's public HTTP API (the same
 * requests the old client sent), restated here as plain types so nothing in this file imports the
 * third-party package.
 *
 * The only transport is global `fetch`. Errors are `ThreadStoreRequestError`, whose `name` is
 * `"PlatformRequestError"` so `isMissingThread` and the learning runtime keep recognising a 404
 * exactly as before.
 */
import { randomUUID } from "node:crypto";

export const MANAGED_INTELLIGENCE_API_URL =
  "https://api.intelligence.copilotkit.ai";
export const MANAGED_INTELLIGENCE_WS_URL =
  "wss://realtime.intelligence.copilotkit.ai";

/** The platform's typed HTTP error. Name and `status` are the contract callers branch on. */
export class ThreadStoreRequestError extends Error {
  readonly status: number;
  readonly retryable?: boolean;
  constructor(message: string, status: number, retryable?: boolean) {
    super(message);
    this.name = "PlatformRequestError";
    this.status = status;
    this.retryable = retryable;
  }
}

export type ThreadSummary = {
  id: string;
  userId?: string;
  agentId?: string;
  name?: string;
  archived?: boolean;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
};

export type ThreadMessage = {
  id: string;
  role: string;
  content?: unknown;
  activityType?: string;
  toolCalls?: { id: string; name: string; args: string }[];
  toolCallId?: string;
  [key: string]: unknown;
};

export type ThreadMessagesResponse = { messages: ThreadMessage[] };
export type ListThreadsResponse = {
  threads: ThreadSummary[];
  nextCursor?: string | null;
};
export type ListMemoriesResponse = { memories: Record<string, unknown>[] };
export type RecallMemoriesResponse = { memories: Record<string, unknown>[] };

/** The Learning Inspector projection, as the admin overview reads it. */
export type InspectorLearningSnapshot = {
  schemaVersion: 1;
  projectKey: string;
  snapshotVersion: string;
  webAppOrigin: string;
  configuration: {
    state: "not_configured" | "invalid" | "configured" | "selection_required";
    container?: { id: string; name: string };
  };
  pendingThreadCount: number;
  pendingCandidateCount: number;
  run: {
    hasActiveRun: boolean;
    hasEverSucceeded: boolean;
    latest: { status: string; completedAt: string | null } | null;
  };
  skillsPage: {
    items: unknown[];
    total: number;
    page: number;
    pageSize: number;
  };
  insightsPage: {
    items: unknown[];
    total: number;
    page: number;
    pageSize: number;
  };
  links: { learning: string; candidates: string | null; runs: string | null };
};

export type InspectorMetadata = Record<string, unknown>;

export type RuntimeEntitlementResponse =
  | {
      status: "ready";
      entitlement: {
        active: boolean;
        source: string;
        features: Record<string, boolean>;
        limits: Record<string, number>;
        planCode?: string;
        entitlementSource?: string;
      };
    }
  | {
      status: "degraded" | "misconfigured" | "unavailable";
      error: {
        code: string;
        message: string;
        retryable: boolean;
        requestId?: string;
        traceId?: string;
      };
    };

export type AcquireThreadLockRequest = {
  supportsBackendThreadId?: boolean;
  threadId: string;
  runId: string;
  userId: string;
  agentId: string;
  learningContainerId?: string;
  channelDeliveryId?: string;
  requestId?: string;
  lockKeyPrefix?: string;
  ttlSeconds?: number;
};
export type AcquireThreadLockResponse = {
  threadId: string;
  runId: string;
  joinToken: string;
  backendThreadId?: string;
  ttlSeconds?: number;
};
export type RenewThreadLockRequest = {
  threadId: string;
  runId: string;
  ttlSeconds: number;
  lockKeyPrefix?: string;
  signal?: AbortSignal;
};
export type RenewThreadLockResponse = {
  ttlSeconds: number;
  threadId?: string;
  runId?: string;
  status?: "renewed" | "completed";
};
export type CleanupThreadLockRequest = { threadId: string; runId: string };

/** Learned-skills delivery failure codes (stable, shared with the learning runtime). */
export type LearnedSkillsErrorCode =
  | "INVALID_CONFIG"
  | "AUTHENTICATION_FAILED"
  | "AUTHORIZATION_FAILED"
  | "ENTITLEMENT_REQUIRED"
  | "DELIVERY_DISABLED"
  | "CONTAINER_NOT_FOUND"
  | "REVISION_NOT_FOUND"
  | "REVISION_REVOKED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "INVALID_SNAPSHOT"
  | "UNSUPPORTED_SERVER";

const LEARNED_SKILLS_MESSAGES: Record<LearnedSkillsErrorCode, string> = {
  INVALID_CONFIG: "Invalid learned-skills request configuration.",
  AUTHENTICATION_FAILED: "Learned-skills authentication failed.",
  AUTHORIZATION_FAILED: "Learned-skills access was denied.",
  ENTITLEMENT_REQUIRED: "Learned-skills delivery requires an entitlement.",
  DELIVERY_DISABLED: "Learned-skills delivery is disabled.",
  CONTAINER_NOT_FOUND: "The learning container was not found.",
  REVISION_NOT_FOUND: "The learned-skills revision was not found.",
  REVISION_REVOKED: "The learned-skills revision was revoked.",
  NETWORK_ERROR: "The learned-skills request failed during transport.",
  TIMEOUT: "The learned-skills request timed out.",
  INVALID_SNAPSHOT: "The learned-skills response metadata is invalid.",
  UNSUPPORTED_SERVER:
    "The server returned an unsupported learned-skills response.",
};

export class LearnedSkillsError extends Error {
  readonly code: LearnedSkillsErrorCode;
  readonly retryable: boolean;
  readonly cause?: unknown;
  constructor(
    code: LearnedSkillsErrorCode,
    retryable: boolean,
    cause?: unknown,
  ) {
    super(LEARNED_SKILLS_MESSAGES[code]);
    this.code = code;
    this.retryable = retryable;
    this.name = "LearnedSkillsError";
    if (cause !== undefined) this.cause = cause;
  }
}

export type GetLearnedSkillsSnapshotRequest = {
  containerId: string;
  revision?: string;
  ifNoneMatch?: string;
  signal?: AbortSignal;
};

export type LearnedSkillsSnapshotResult =
  | {
      status: "snapshot";
      bytes: Uint8Array;
      revision: string;
      etag: string;
      contentType: string;
    }
  | { status: "unchanged"; revision: string; etag: string };

export type GetLearnedSkillsSnapshotsRequest = {
  containers: readonly Omit<GetLearnedSkillsSnapshotRequest, "signal">[];
  signal?: AbortSignal;
};

export type LearnedSkillsBatchResult = { containerId: string } & (
  | LearnedSkillsSnapshotResult
  | { status: "error"; error: LearnedSkillsError }
);

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const LEARNED_SKILLS_DENIALS = new Set([
  "AUTHENTICATION_FAILED",
  "AUTHORIZATION_FAILED",
  "ENTITLEMENT_REQUIRED",
  "DELIVERY_DISABLED",
  "CONTAINER_NOT_FOUND",
  "REVISION_NOT_FOUND",
  "REVISION_REVOKED",
]);
const ETAG_PATTERN = /^"[a-f0-9]{64}"$/;

function learnedSkillsErrorBody(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!signal) return response.json();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else response.json().then(resolve, reject);
    // The listener is short-lived; remove it once the body settles.
    response.json().then(
      () => signal.removeEventListener("abort", onAbort),
      () => signal.removeEventListener("abort", onAbort),
    );
  });
}

function learnedSkillsResponseError(body: unknown): LearnedSkillsError {
  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error: unknown }).error;
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string" &&
      Object.hasOwn(LEARNED_SKILLS_MESSAGES, error.code) &&
      "message" in error &&
      typeof error.message === "string" &&
      "category" in error &&
      typeof error.category === "string" &&
      "retryable" in error &&
      typeof error.retryable === "boolean"
    ) {
      return new LearnedSkillsError(
        error.code as LearnedSkillsErrorCode,
        error.retryable,
      );
    }
  }
  return new LearnedSkillsError("UNSUPPORTED_SERVER", false);
}

function parseLearnedSkillsBatch(
  body: unknown,
  requests: readonly Omit<GetLearnedSkillsSnapshotRequest, "signal">[],
): LearnedSkillsBatchResult[] {
  const invalid = () => {
    if (body && typeof body === "object" && "containers" in body) {
      const containers = (body as { containers: unknown }).containers;
      if (Array.isArray(containers)) {
        const denial = containers.find(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            requests.some(
              (request) =>
                (entry as { containerId?: unknown }).containerId ===
                request.containerId,
            ) &&
            (entry as { status?: unknown }).status === "error" &&
            LEARNED_SKILLS_DENIALS.has(
              ((entry as { error?: { code?: string } }).error?.code ??
                "") as string,
            ),
        ) as { error: { code: LearnedSkillsErrorCode } } | undefined;
        if (denial) return new LearnedSkillsError(denial.error.code, false);
      }
    }
    return new LearnedSkillsError("INVALID_SNAPSHOT", false);
  };
  if (
    !body ||
    typeof body !== "object" ||
    !("containers" in body) ||
    !Array.isArray((body as { containers: unknown }).containers) ||
    (body as { containers: unknown[] }).containers.length !== requests.length
  )
    throw invalid();
  return (body as { containers: unknown[] }).containers.map(
    (rawEntry, index) => {
      const request = requests[index];
      if (!request) throw invalid();
      const entry = rawEntry as Record<string, unknown> | null;
      if (
        !entry ||
        typeof entry !== "object" ||
        entry.containerId !== request.containerId
      )
        throw invalid();
      if (entry.status === "error") {
        const error = entry.error as
          | { code?: string; retryable?: boolean }
          | undefined;
        if (
          !error ||
          typeof error !== "object" ||
          !Object.hasOwn(LEARNED_SKILLS_MESSAGES, error.code ?? "") ||
          typeof error.retryable !== "boolean"
        )
          throw invalid();
        return {
          containerId: entry.containerId as string,
          status: "error",
          error: new LearnedSkillsError(
            error.code as LearnedSkillsErrorCode,
            error.retryable,
          ),
        };
      }
      if (
        typeof entry.revision !== "string" ||
        !entry.revision.trim() ||
        typeof entry.etag !== "string" ||
        !ETAG_PATTERN.test(entry.etag) ||
        (request.revision !== undefined && entry.revision !== request.revision)
      )
        throw invalid();
      if (entry.status === "unchanged") {
        if (
          request.ifNoneMatch !== entry.etag ||
          "bytesBase64" in entry ||
          "contentType" in entry
        )
          throw invalid();
        return {
          containerId: entry.containerId as string,
          status: "unchanged",
          revision: entry.revision,
          etag: entry.etag,
        };
      }
      if (
        entry.status !== "snapshot" ||
        entry.contentType !== "application/zip" ||
        typeof entry.bytesBase64 !== "string" ||
        !entry.bytesBase64.length ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
          entry.bytesBase64,
        )
      )
        throw invalid();
      const bytes = Buffer.from(entry.bytesBase64, "base64");
      if (bytes.toString("base64") !== entry.bytesBase64) throw invalid();
      return {
        containerId: entry.containerId as string,
        status: "snapshot",
        revision: entry.revision,
        etag: entry.etag,
        contentType: entry.contentType,
        bytes: new Uint8Array(bytes),
      };
    },
  );
}

/** The structural contract the learning runtime and the retired runtime's handlers need. */
export type OrboIntelligenceLike = Pick<
  OrboIntelligence,
  | "getThread"
  | "getInspectorLearning"
  | "getLearnedSkillsSnapshot"
  | "getLearnedSkillsSnapshots"
>;

export type ThreadStoreConfig = {
  apiUrl?: string;
  wsUrl?: string;
  apiKey: string;
  getLearningContainerId?: (input: {
    agentId: string;
    input: { threadId: string };
    user?: { id: string };
  }) => Promise<string | undefined>;
};

function configuredUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim();
  return trimmed ? trimmed : undefined;
}

function deriveRunnerWsUrl(wsUrl: string): string {
  if (wsUrl.endsWith("/runner")) return wsUrl;
  if (wsUrl.endsWith("/client")) return `${wsUrl.slice(0, -7)}/runner`;
  if (wsUrl.endsWith("/channels")) return `${wsUrl.slice(0, -9)}/runner`;
  return `${wsUrl}/runner`;
}

function deriveClientWsUrl(wsUrl: string): string {
  if (wsUrl.endsWith("/client")) return wsUrl;
  if (wsUrl.endsWith("/runner")) return `${wsUrl.slice(0, -7)}/client`;
  if (wsUrl.endsWith("/channels")) return `${wsUrl.slice(0, -9)}/client`;
  return `${wsUrl}/client`;
}

function deriveChannelsWsUrl(wsUrl: string): string {
  if (wsUrl.endsWith("/channels")) return wsUrl;
  if (wsUrl.endsWith("/runner")) return `${wsUrl.slice(0, -7)}/channels`;
  if (wsUrl.endsWith("/client")) return `${wsUrl.slice(0, -7)}/channels`;
  return `${wsUrl}/channels`;
}

function assertConfiguredApiKey(apiKey: string): void {
  if (typeof apiKey === "string" && apiKey.trim() !== "") return;
  throw new Error(
    "ORBO Intelligence `apiKey` is required and cannot be blank. It is the project API key, normally read from the ORBO_INTELLIGENCE_API_KEY environment variable.",
  );
}

export class OrboIntelligence {
  readonly #apiUrl: string;
  readonly #runnerWsUrl: string;
  readonly #clientWsUrl: string;
  readonly #channelsWsUrl: string;
  readonly #apiKey: string;
  readonly #getLearningContainerId?: ThreadStoreConfig["getLearningContainerId"];
  readonly #onThreadCreated = new Set<(thread: ThreadSummary) => void>();
  readonly #onThreadUpdated = new Set<(thread: ThreadSummary) => void>();
  readonly #onThreadDeleted = new Set<
    (payload: { threadId: string }) => void
  >();

  constructor(config: ThreadStoreConfig) {
    assertConfiguredApiKey(config.apiKey);
    const configuredApiUrl = configuredUrl(config.apiUrl);
    const configuredWsUrl = configuredUrl(config.wsUrl);
    const intelligenceWsUrl = (
      configuredWsUrl ?? MANAGED_INTELLIGENCE_WS_URL
    ).replace(/\/$/, "");
    this.#apiUrl = (configuredApiUrl ?? MANAGED_INTELLIGENCE_API_URL).replace(
      /\/$/,
      "",
    );
    this.#runnerWsUrl = deriveRunnerWsUrl(intelligenceWsUrl);
    this.#clientWsUrl = deriveClientWsUrl(intelligenceWsUrl);
    this.#channelsWsUrl = deriveChannelsWsUrl(intelligenceWsUrl);
    this.#apiKey = config.apiKey;
    this.#getLearningContainerId = config.getLearningContainerId;
  }

  ɵgetApiUrl(): string {
    return this.#apiUrl;
  }
  ɵgetRunnerWsUrl(): string {
    return this.#runnerWsUrl;
  }
  ɵgetClientWsUrl(): string {
    return this.#clientWsUrl;
  }
  ɵgetChannelsWsUrl(): string {
    return this.#channelsWsUrl;
  }
  ɵgetRunnerAuthToken(): string {
    return this.#apiKey;
  }
  ɵgetApiKey(): string {
    return this.#apiKey;
  }
  ɵgetLearningContainerId(): ThreadStoreConfig["getLearningContainerId"] {
    return this.#getLearningContainerId;
  }
  ɵisEnterpriseLearningEnabled(): boolean {
    return false;
  }

  onThreadCreated(callback: (thread: ThreadSummary) => void): () => void {
    this.#onThreadCreated.add(callback);
    return () => this.#onThreadCreated.delete(callback);
  }
  onThreadUpdated(callback: (thread: ThreadSummary) => void): () => void {
    this.#onThreadUpdated.add(callback);
    return () => this.#onThreadUpdated.delete(callback);
  }
  onThreadDeleted(
    callback: (payload: { threadId: string }) => void,
  ): () => void {
    this.#onThreadDeleted.add(callback);
    return () => this.#onThreadDeleted.delete(callback);
  }

  #invoke(callbacks: Set<(value: never) => void>, payload: unknown): void {
    for (const callback of callbacks) {
      try {
        (callback as (value: unknown) => void)(payload);
      } catch {
        // Lifecycle listeners are observers; a throwing one must not fail the request.
      }
    }
  }

  async #request<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetch(`${this.#apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.#apiKey}`,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new ThreadStoreRequestError(
        `Intelligence platform error ${response.status}: ${text || response.statusText}`,
        response.status,
      );
    }
    const text = await response.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  async listThreads(params: {
    userId: string;
    agentId: string;
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<ListThreadsResponse> {
    const query: Record<string, string> = {
      userId: params.userId,
      agentId: params.agentId,
    };
    if (params.includeArchived) query.includeArchived = "true";
    if (params.limit != null) query.limit = String(params.limit);
    if (params.cursor) query.cursor = params.cursor;
    return this.#request(
      "GET",
      `/api/threads?${new URLSearchParams(query).toString()}`,
    );
  }

  async createThread(params: {
    threadId: string;
    userId: string;
    agentId: string;
    name?: string;
    learningContainerId?: string;
  }): Promise<ThreadSummary> {
    const response = await this.#request<{ thread: ThreadSummary }>(
      "POST",
      "/api/threads",
      {
        threadId: params.threadId,
        userId: params.userId,
        agentId: params.agentId,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.learningContainerId !== undefined
          ? { learningContainerId: params.learningContainerId }
          : {}),
      },
    );
    this.#invoke(
      this.#onThreadCreated as Set<(value: never) => void>,
      response.thread,
    );
    return response.thread;
  }

  async getThread(params: {
    threadId: string;
    userId: string;
  }): Promise<ThreadSummary> {
    const qs = new URLSearchParams({ userId: params.userId }).toString();
    const response = await this.#request<{ thread: ThreadSummary }>(
      "GET",
      `/api/threads/${encodeURIComponent(params.threadId)}?${qs}`,
    );
    return response.thread;
  }

  async getOrCreateThread(params: {
    threadId: string;
    userId: string;
    agentId: string;
    learningContainerId?: string;
  }): Promise<{ thread: ThreadSummary; created: boolean }> {
    try {
      return {
        thread: await this.getThread({
          threadId: params.threadId,
          userId: params.userId,
        }),
        created: false,
      };
    } catch (error) {
      if (!(error instanceof ThreadStoreRequestError) || error.status !== 404)
        throw error;
    }
    try {
      return {
        thread: await this.createThread(params),
        created: true,
      };
    } catch (error) {
      if (error instanceof ThreadStoreRequestError && error.status === 409) {
        return {
          thread: await this.getThread({
            threadId: params.threadId,
            userId: params.userId,
          }),
          created: false,
        };
      }
      throw error;
    }
  }

  async getThreadMessages(params: {
    threadId: string;
    userId: string;
    channelDeliveryId?: string;
  }): Promise<ThreadMessagesResponse> {
    const qs = new URLSearchParams({ userId: params.userId }).toString();
    return this.#request(
      "GET",
      `/api/threads/${encodeURIComponent(params.threadId)}/messages?${qs}`,
      undefined,
      params.channelDeliveryId
        ? { "X-Cpki-Channel-Delivery-Id": params.channelDeliveryId }
        : undefined,
    );
  }

  async ɵgetThreadMessageIds(params: {
    threadId: string;
    userId: string;
    channelDeliveryId?: string;
  }): Promise<string[]> {
    const qs = new URLSearchParams({
      userId: params.userId,
      fields: "id",
    }).toString();
    const response = await this.#request<ThreadMessagesResponse>(
      "GET",
      `/api/threads/${encodeURIComponent(params.threadId)}/messages?${qs}`,
      undefined,
      params.channelDeliveryId
        ? { "X-Cpki-Channel-Delivery-Id": params.channelDeliveryId }
        : undefined,
    );
    return response.messages.map((message) => message.id);
  }

  async updateThread(params: {
    threadId: string;
    userId: string;
    agentId: string;
    updates: Record<string, unknown>;
  }): Promise<ThreadSummary> {
    const response = await this.#request<{ thread: ThreadSummary }>(
      "PATCH",
      `/api/threads/${encodeURIComponent(params.threadId)}`,
      { userId: params.userId, agentId: params.agentId, ...params.updates },
    );
    this.#invoke(
      this.#onThreadUpdated as Set<(value: never) => void>,
      response.thread,
    );
    return response.thread;
  }

  async archiveThread(params: {
    threadId: string;
    userId: string;
    agentId: string;
  }): Promise<void> {
    const response = await this.#request<{ thread: ThreadSummary }>(
      "PATCH",
      `/api/threads/${encodeURIComponent(params.threadId)}`,
      { userId: params.userId, agentId: params.agentId, archived: true },
    );
    this.#invoke(
      this.#onThreadUpdated as Set<(value: never) => void>,
      response.thread,
    );
  }

  async deleteThread(params: {
    threadId: string;
    userId: string;
    agentId: string;
  }): Promise<void> {
    await this.#request(
      "DELETE",
      `/api/threads/${encodeURIComponent(params.threadId)}`,
      {
        userId: params.userId,
        agentId: params.agentId,
        reason: `Deleted via ORBO runtime (userId=${params.userId}, agentId=${params.agentId})`,
      },
    );
    this.#invoke(this.#onThreadDeleted as Set<(value: never) => void>, {
      threadId: params.threadId,
    });
  }

  async getThreadEvents(params: {
    threadId: string;
    userId: string;
  }): Promise<unknown> {
    if (typeof params.userId !== "string" || params.userId === "")
      throw new TypeError("getThreadEvents requires a non-empty userId");
    const qs = new URLSearchParams({ userId: params.userId }).toString();
    return this.#request(
      "GET",
      `/api/_inspect/threads/${encodeURIComponent(params.threadId)}/events?${qs}`,
    );
  }

  async getThreadState(params: {
    threadId: string;
    userId: string;
  }): Promise<unknown> {
    if (typeof params.userId !== "string" || params.userId === "")
      throw new TypeError("getThreadState requires a non-empty userId");
    const qs = new URLSearchParams({ userId: params.userId }).toString();
    return this.#request(
      "GET",
      `/api/_inspect/threads/${encodeURIComponent(params.threadId)}/state?${qs}`,
    );
  }

  async ɵsubscribeToThreads(params: {
    userId: string;
  }): Promise<{ joinToken: string }> {
    return this.#request("POST", "/api/threads/subscribe", {
      userId: params.userId,
    });
  }

  async ɵacquireThreadLock(
    params: AcquireThreadLockRequest,
  ): Promise<AcquireThreadLockResponse> {
    return this.#request(
      "POST",
      `/api/threads/${encodeURIComponent(params.threadId)}/lock`,
      {
        runId: params.runId,
        userId: params.userId,
        agentId: params.agentId,
        ...(params.supportsBackendThreadId === undefined
          ? {}
          : { supportsBackendThreadId: params.supportsBackendThreadId }),
        ...(params.learningContainerId !== undefined
          ? { learningContainerId: params.learningContainerId }
          : {}),
        ...(params.requestId !== undefined
          ? { requestId: params.requestId }
          : {}),
        ...(params.lockKeyPrefix !== undefined
          ? { lockKeyPrefix: params.lockKeyPrefix }
          : {}),
        ...(params.ttlSeconds !== undefined
          ? { ttlSeconds: params.ttlSeconds }
          : {}),
      },
      params.channelDeliveryId
        ? { "X-Cpki-Channel-Delivery-Id": params.channelDeliveryId }
        : undefined,
    );
  }

  async ɵcleanupThreadLock(params: CleanupThreadLockRequest): Promise<void> {
    await this.#request(
      "DELETE",
      `/api/threads/${encodeURIComponent(params.threadId)}/lock`,
      { runId: params.runId },
    );
  }

  async ɵrenewThreadLock(
    params: RenewThreadLockRequest,
  ): Promise<RenewThreadLockResponse> {
    return this.#request(
      "PATCH",
      `/api/threads/${encodeURIComponent(params.threadId)}/lock`,
      {
        runId: params.runId,
        ttlSeconds: params.ttlSeconds,
        ...(params.lockKeyPrefix !== undefined
          ? { lockKeyPrefix: params.lockKeyPrefix }
          : {}),
      },
      undefined,
      params.signal,
    );
  }

  async listMemories(params: {
    userId: string;
    includeInvalidated?: boolean;
  }): Promise<ListMemoriesResponse> {
    const qs = params.includeInvalidated ? "?includeInvalidated=true" : "";
    return this.#request("GET", `/api/memories${qs}`, undefined, {
      "x-cpki-user-id": params.userId,
    });
  }

  async createMemory(params: {
    userId: string;
    content: string;
    kind: string;
    scope?: string;
    sourceThreadIds?: string[];
  }): Promise<unknown> {
    return this.#request(
      "POST",
      "/api/memories",
      {
        content: params.content,
        kind: params.kind,
        ...(params.scope !== undefined ? { scope: params.scope } : {}),
        sourceThreadIds: params.sourceThreadIds ?? [],
      },
      { "x-cpki-user-id": params.userId },
    );
  }

  async updateMemory(params: {
    userId: string;
    id: string;
    content: string;
    kind: string;
    scope?: string;
    sourceThreadIds?: string[];
  }): Promise<unknown> {
    return this.#request(
      "PATCH",
      `/api/memories/${encodeURIComponent(params.id)}`,
      {
        content: params.content,
        kind: params.kind,
        ...(params.scope !== undefined ? { scope: params.scope } : {}),
        sourceThreadIds: params.sourceThreadIds ?? [],
      },
      { "x-cpki-user-id": params.userId },
    );
  }

  async removeMemory(params: { userId: string; id: string }): Promise<void> {
    await this.#request(
      "DELETE",
      `/api/memories/${encodeURIComponent(params.id)}`,
      undefined,
      {
        "x-cpki-user-id": params.userId,
      },
    );
  }

  async recallMemories(params: {
    userId: string;
    query: string;
    limit?: number;
    scope?: string;
  }): Promise<RecallMemoriesResponse> {
    return this.#request(
      "POST",
      "/api/memories/recall",
      {
        query: params.query,
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.scope !== undefined ? { scope: params.scope } : {}),
      },
      { "x-cpki-user-id": params.userId },
    );
  }

  async ɵsubscribeToMemories(params: { userId: string }): Promise<unknown> {
    return this.#request("POST", "/api/memories/subscribe", undefined, {
      "x-cpki-user-id": params.userId,
    });
  }

  /**
   * The Inspector projections are parsed loosely here: the retired runtime validated them with
   * private parsers that are not re-exported. A 404/204 is compatible absence (`undefined`), and
   * any other non-2xx is a typed platform error.
   */
  /**
   * Fetch one authorized learned-skills ZIP with this client's project key. No retries, archive
   * parsing, or cache; the caller signal bounds the request and body read.
   */
  async getLearnedSkillsSnapshot(
    params: GetLearnedSkillsSnapshotRequest,
  ): Promise<LearnedSkillsSnapshotResult> {
    try {
      params.signal?.throwIfAborted();
      if (
        typeof params.containerId !== "string" ||
        !params.containerId.trim() ||
        (params.revision !== undefined &&
          (typeof params.revision !== "string" || !params.revision.length)) ||
        (params.ifNoneMatch !== undefined &&
          (typeof params.ifNoneMatch !== "string" ||
            !params.ifNoneMatch.length ||
            /[\r\n]/.test(params.ifNoneMatch)))
      )
        throw new LearnedSkillsError("INVALID_CONFIG", false);
      let url: URL;
      try {
        url = new URL(
          `${this.#apiUrl}/api/v1/learning/containers/${encodeURIComponent(params.containerId)}/skills`,
        );
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new Error("Invalid API URL");
        if (params.revision !== undefined)
          url.searchParams.set("revision", params.revision);
      } catch {
        throw new LearnedSkillsError("INVALID_CONFIG", false);
      }
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          Accept: "application/zip",
          ...(params.ifNoneMatch !== undefined
            ? { "If-None-Match": params.ifNoneMatch }
            : {}),
        },
        signal: params.signal,
        redirect: "error",
      });
      if (response.status === 401) {
        response.body?.cancel().catch(() => {});
        throw new LearnedSkillsError("AUTHENTICATION_FAILED", false);
      }
      if (response.status !== 403) params.signal?.throwIfAborted();
      if (response.status !== 200 && response.status !== 304) {
        const denialCode: LearnedSkillsErrorCode | undefined =
          response.status === 403 ? "AUTHORIZATION_FAILED" : undefined;
        let body: unknown;
        try {
          body = await learnedSkillsErrorBody(response, params.signal);
        } catch (error) {
          if (denialCode) {
            throw new LearnedSkillsError(
              denialCode,
              false,
              error instanceof SyntaxError ? undefined : error,
            );
          }
          params.signal?.throwIfAborted();
          if (!(error instanceof SyntaxError)) throw error;
        }
        const responseError = learnedSkillsResponseError(body);
        if (
          response.status === 403 &&
          !LEARNED_SKILLS_DENIALS.has(responseError.code)
        )
          throw new LearnedSkillsError(
            denialCode as LearnedSkillsErrorCode,
            false,
          );
        throw responseError;
      }
      const revision = response.headers.get("X-CopilotKit-Skills-Revision");
      const etag = response.headers.get("ETag");
      if (
        !revision ||
        !etag ||
        !ETAG_PATTERN.test(etag) ||
        (params.revision !== undefined && revision !== params.revision)
      )
        throw new LearnedSkillsError("INVALID_SNAPSHOT", false);
      if (response.status === 304) {
        if (params.ifNoneMatch === undefined)
          throw new LearnedSkillsError("INVALID_SNAPSHOT", false);
        return { status: "unchanged", revision, etag };
      }
      const contentType = response.headers.get("Content-Type");
      if (
        !contentType ||
        (contentType.split(";", 1)[0] ?? "").trim().toLowerCase() !==
          "application/zip"
      )
        throw new LearnedSkillsError("INVALID_SNAPSHOT", false);
      const bytes = new Uint8Array(await response.arrayBuffer());
      params.signal?.throwIfAborted();
      return { status: "snapshot", bytes, revision, etag, contentType };
    } catch (error) {
      if (error instanceof LearnedSkillsError) throw error;
      const cause = params.signal?.aborted ? params.signal.reason : error;
      if (cause instanceof Error && cause.name === "TimeoutError")
        throw new LearnedSkillsError("TIMEOUT", true, cause);
      if (
        params.signal?.aborted ||
        (cause instanceof Error && cause.name === "AbortError")
      )
        throw cause;
      throw new LearnedSkillsError("NETWORK_ERROR", true, error);
    }
  }

  /** Fetch all requested containers in one authorized request, without retries. */
  async getLearnedSkillsSnapshots(
    params: GetLearnedSkillsSnapshotsRequest,
  ): Promise<LearnedSkillsBatchResult[]> {
    try {
      params.signal?.throwIfAborted();
      const containers = params.containers;
      if (
        !Array.isArray(containers) ||
        containers.length < 1 ||
        containers.length > 50 ||
        new Set(containers.map((item) => item?.containerId)).size !==
          containers.length
      )
        throw new LearnedSkillsError("INVALID_CONFIG", false);
      for (const item of containers) {
        if (
          !item ||
          typeof item.containerId !== "string" ||
          !item.containerId.trim() ||
          hasControlCharacter(item.containerId) ||
          (item.revision !== undefined &&
            (typeof item.revision !== "string" || !item.revision.trim())) ||
          (item.ifNoneMatch !== undefined &&
            !ETAG_PATTERN.test(item.ifNoneMatch))
        )
          throw new LearnedSkillsError("INVALID_CONFIG", false);
        try {
          encodeURIComponent(item.containerId);
        } catch {
          throw new LearnedSkillsError("INVALID_CONFIG", false);
        }
      }
      let url: URL;
      try {
        url = new URL(`${this.#apiUrl}/api/v1/learning/skills/batch`);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new Error();
      } catch {
        throw new LearnedSkillsError("INVALID_CONFIG", false);
      }
      const response = await fetch(url.toString(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          containers: containers.map(
            ({ containerId, revision, ifNoneMatch }) => ({
              containerId,
              ...(revision !== undefined ? { revision } : {}),
              ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
            }),
          ),
        }),
        signal: params.signal,
        redirect: "error",
      });
      if (response.status === 401) {
        response.body?.cancel().catch(() => {});
        throw new LearnedSkillsError("AUTHENTICATION_FAILED", false);
      }
      if (response.status !== 403) params.signal?.throwIfAborted();
      if (response.status !== 200) {
        let body: unknown;
        try {
          body = await learnedSkillsErrorBody(response, params.signal);
        } catch (error) {
          if (response.status === 403)
            throw new LearnedSkillsError("AUTHORIZATION_FAILED", false);
          params.signal?.throwIfAborted();
          if (!(error instanceof SyntaxError)) throw error;
        }
        const responseError = learnedSkillsResponseError(body);
        if (
          response.status === 403 &&
          !LEARNED_SKILLS_DENIALS.has(responseError.code)
        )
          throw new LearnedSkillsError("AUTHORIZATION_FAILED", false);
        throw responseError;
      }
      const batchContentType = response.headers.get("Content-Type");
      if (
        batchContentType?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json"
      )
        throw new LearnedSkillsError("INVALID_SNAPSHOT", false);
      let body: unknown;
      try {
        body = await learnedSkillsErrorBody(response, params.signal);
      } catch (error) {
        if (error instanceof SyntaxError)
          throw new LearnedSkillsError("INVALID_SNAPSHOT", false);
        throw error;
      }
      params.signal?.throwIfAborted();
      return parseLearnedSkillsBatch(body, containers);
    } catch (error) {
      if (error instanceof LearnedSkillsError) throw error;
      const cause = params.signal?.aborted ? params.signal.reason : error;
      if (cause instanceof Error && cause.name === "TimeoutError")
        throw new LearnedSkillsError("TIMEOUT", true, cause);
      if (
        params.signal?.aborted ||
        (cause instanceof Error && cause.name === "AbortError")
      )
        throw cause;
      throw new LearnedSkillsError("NETWORK_ERROR", true, error);
    }
  }

  /** Experimental Learning management namespace (unused by ORBO's handlers today). */
  readonly experimental = { learning: {} };

  async ɵgetManagedChannelAsset(
    assetId: string,
  ): Promise<{ bytes: Uint8Array; mimeType?: string }> {
    const path = `/api/channels/files/${encodeURIComponent(assetId)}`;
    const response = await fetch(`${this.#apiUrl}${path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.#apiKey}` },
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new ThreadStoreRequestError(
        `Intelligence platform error ${response.status}: ${text || response.statusText}`,
        response.status,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const mimeType = response.headers.get("content-type") ?? undefined;
    return { bytes, ...(mimeType ? { mimeType } : {}) };
  }

  async ɵgetActiveJoinCode(params: {
    threadId: string;
    userId: string;
  }): Promise<{ joinCode?: string }> {
    const qs = new URLSearchParams({ userId: params.userId }).toString();
    return this.#request(
      "GET",
      `/api/threads/${encodeURIComponent(params.threadId)}/join-code?${qs}`,
    );
  }

  async ɵconnectThread(params: {
    threadId: string;
    userId: string;
    agentId: string;
  }): Promise<unknown> {
    return (
      (await this.#request(
        "POST",
        `/api/threads/${encodeURIComponent(params.threadId)}/connect`,
        { userId: params.userId, agentId: params.agentId },
      )) ?? null
    );
  }

  async ɵconnectTrajectory(params: {
    trajectoryId: string;
    user: { id: string; name?: string };
    signal?: AbortSignal;
  }): Promise<unknown> {
    const response = await fetch(`${this.#apiUrl}/api/trajectories/join`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.#apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        trajectoryId: params.trajectoryId,
        appUserId: params.user.id,
      }),
      signal: params.signal,
      redirect: "error",
    });
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw new ThreadStoreRequestError(
        `Intelligence platform error ${response.status}`,
        response.status,
      );
    }
    return payload;
  }

  async getInspectorMetadata(): Promise<InspectorMetadata | undefined> {
    const response = await fetch(`${this.#apiUrl}/api/inspector/metadata`, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.#apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 204 || response.status === 404) return undefined;
    if (!response.ok) {
      throw new ThreadStoreRequestError(
        `Intelligence platform error ${response.status}`,
        response.status,
      );
    }
    return response.json();
  }

  async getInspectorLearning(request: {
    agentId?: string;
    skillsPage?: number;
    insightsPage?: number;
    runtimeContainerId?: string;
  }): Promise<InspectorLearningSnapshot> {
    const url = new URL(`${this.#apiUrl}/api/inspector/learning`);
    if (request.agentId) url.searchParams.set("agentId", request.agentId);
    if (request.skillsPage)
      url.searchParams.set("skillsPage", String(request.skillsPage));
    if (request.insightsPage)
      url.searchParams.set("insightsPage", String(request.insightsPage));
    if (request.runtimeContainerId)
      url.searchParams.set("runtimeContainerId", request.runtimeContainerId);
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.#apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      throw new ThreadStoreRequestError(
        `Intelligence platform error ${response.status}`,
        response.status,
        response.status === 429 || response.status >= 500,
      );
    }
    const snapshot = (await response.json()) as InspectorLearningSnapshot;
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      snapshot.schemaVersion !== 1 ||
      typeof snapshot.configuration?.state !== "string" ||
      typeof snapshot.run?.hasActiveRun !== "boolean" ||
      typeof snapshot.skillsPage?.total !== "number" ||
      typeof snapshot.insightsPage?.total !== "number"
    ) {
      throw new ThreadStoreRequestError(
        "Invalid Inspector Learning response",
        502,
        true,
      );
    }
    return snapshot;
  }

  async getRuntimeEntitlements(): Promise<RuntimeEntitlementResponse> {
    const response = await fetch(`${this.#apiUrl}/api/entitlements/runtime`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.#apiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) {
      throw new ThreadStoreRequestError(
        `Runtime entitlement request failed with status ${response.status}`,
        response.status,
        response.status === 408 ||
          response.status === 425 ||
          response.status === 429 ||
          response.status >= 500,
      );
    }
    const payload = (await response.json()) as
      | RuntimeEntitlementResponse
      | {
          active: boolean;
          source: string;
          features: Record<string, boolean>;
          limits: Record<string, number>;
          organizationId?: string;
          planCode?: string;
          entitlementSource?: string;
        };
    if ("status" in payload) return payload;
    return {
      status: "ready",
      entitlement: {
        active: payload.active,
        source: payload.source,
        features: payload.features,
        limits: payload.limits,
        ...(payload.planCode !== undefined
          ? { planCode: payload.planCode }
          : {}),
        ...(payload.entitlementSource !== undefined
          ? { entitlementSource: payload.entitlementSource }
          : {}),
      },
    };
  }

  async annotate(params: {
    userId: string;
    threadId: string;
    type: string;
    payload?: unknown;
    occurredAt?: string;
    clientEventId?: string;
  }): Promise<unknown> {
    const clientEventId = params.clientEventId ?? randomUUID();
    const path = `/connector/annotate/${encodeURIComponent(clientEventId)}`;
    const body: Record<string, unknown> = {
      type: params.type,
      userId: params.userId,
      threadId: params.threadId,
    };
    if (params.payload !== undefined) body.payload = params.payload;
    if (params.occurredAt !== undefined) body.occurredAt = params.occurredAt;
    const response = await this.#request("PUT", path, body);
    if (response == null) {
      throw new ThreadStoreRequestError(
        "annotate: empty or null response body from Intelligence platform",
        502,
      );
    }
    return response;
  }
}
