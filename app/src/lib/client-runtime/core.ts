/**
 * Wave 3 module 7 — client-runtime (core).
 *
 * Self-owned replacement for the browser half of the retired third-party runtime: the AG-UI
 * client that speaks the ORBO runtime's HTTP surface (streaming `run` and `connect` over SSE,
 * `stop`), the agent registry, the frontend-tool registry, the renderer registry, and the
 * React hooks that register into them.
 *
 * The wire protocol is the runtime's own (`copilot-layer/runtime-http.ts`): `GET /info` names the
 * agents, `POST /agent/:id/run` streams AG-UI events as `text/event-stream`, `POST /agent/:id/connect`
 * replays a thread, `POST /agent/:id/stop/:threadId` ends a run. A proxied agent is the same AG-UI
 * client the retired one was, built on the in-repo `AbstractAgent` from `@ag-ui/client` (the open
 * protocol package D2 keeps).
 */

/**
 * Browser-safe UUID: `crypto.randomUUID` exists in every browser this app targets (secure
 * contexts, localhost included); the previous `node:crypto` import was externalized by Vite in
 * the browser build and broke every page that loaded the client runtime.
 */
function randomUUID(): string {
  return globalThis.crypto.randomUUID();
}

import type {
  BaseEvent,
  Message,
  RunAgentInput,
  RunErrorEvent,
  RunFinishedEvent,
  RunStartedEvent,
  ToolCall,
  ToolMessage,
} from "@ag-ui/core";
import { EventType } from "@ag-ui/core";
import type { ReactNode } from "react";

export type { BaseEvent, Message, RunAgentInput, ToolCall, ToolMessage };
export type AgentMessage = Message;

// ---------------------------------------------------------------------------------------------
// Public types (the shapes the app's components already speak)
// ---------------------------------------------------------------------------------------------

export type ToolCallStatusValue = "inProgress" | "executing" | "complete";

export type AgentSubscriber = {
  onRunInitialized?: (params: {
    input: RunAgentInput;
    messages: AgentMessage[];
    state: unknown;
    agent: ProxiedAgent;
  }) => void | Promise<void>;
  onRunStartedEvent?: (params: {
    input: RunAgentInput;
    event: RunStartedEvent;
    messages: AgentMessage[];
    state: unknown;
    agent: ProxiedAgent;
  }) => void | Promise<void>;
  onRunFinishedEvent?: (params: {
    input: RunAgentInput;
    event: RunFinishedEvent;
    messages: AgentMessage[];
    state: unknown;
    agent: ProxiedAgent;
  }) => void | Promise<void>;
  onRunErrorEvent?: (params: {
    input: RunAgentInput;
    event: RunErrorEvent;
    messages: AgentMessage[];
    state: unknown;
    agent: ProxiedAgent;
  }) => void | Promise<void>;
  onRunFailed?: (params: {
    error: unknown;
    agent: ProxiedAgent;
  }) => void | Promise<void>;
  onMessagesChanged?: (params: {
    messages: AgentMessage[];
    state: unknown;
    agent: ProxiedAgent;
  }) => void | Promise<void>;
  onStateChanged?: (params: {
    state: unknown;
    messages: AgentMessage[];
    agent: ProxiedAgent;
  }) => void | Promise<void>;
  onEvent?: (params: { event: BaseEvent }) => void;
  onNewMessage?: (params: { message: AgentMessage }) => void | Promise<void>;
  onNewToolCall?: (params: { toolCall: ToolCall }) => void | Promise<void>;
};

/** A Standard Schema v1 schema (Zod 4's `z.object(...)` satisfies this). */
export type StandardSchemaLike<Input = unknown, Output = Input> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => unknown;
    readonly types?:
      | { readonly input: Input; readonly output: Output }
      | undefined;
  };
};

/** The parsed arguments of a tool, inferred from its `parameters` schema. */
export type InferSchemaOutput<S> =
  S extends StandardSchemaLike<unknown, infer O> ? O : Record<string, unknown>;

export type FrontendTool<
  T extends Record<string, unknown> = Record<string, unknown>,
> = {
  name: string;
  description?: string;
  parameters?: StandardSchemaLike<T>;
  handler?: (
    args: T,
    context: {
      toolCall: ToolCall;
      agent?: ProxiedAgent;
      signal?: AbortSignal;
    },
  ) => Promise<unknown> | unknown;
  followUp?: boolean;
  agentId?: string;
  available?: boolean | "enabled" | "disabled";
  type?: "frontend" | "human-in-the-loop";
};

export type ReactToolCallRenderer<TArgs = unknown> = {
  name: string;
  args?: unknown;
  agentId?: string;
  render: (props: {
    name: string;
    toolCallId: string;
    args: TArgs;
    status: ToolCallStatusValue;
    result: string | undefined;
  }) => ReactNode;
};

export type ActivityRenderer = {
  activityType: string;
  agentId?: string;
  content:
    | { "~standard"?: { validate: (value: unknown) => unknown } }
    | undefined;
  render: (props: {
    activityType: string;
    content: unknown;
    message: AgentMessage;
    agent: ProxiedAgent | undefined;
  }) => ReactNode;
};

export type CopilotKitCoreErrorCode =
  | "agent_run_failed"
  | "agent_run_failed_event"
  | "agent_run_error_event"
  | "agent_connect_failed"
  | "agent_thread_locked"
  | "tool_argument_parse_failed"
  | "tool_handler_failed"
  | "runtime_info_fetch_failed";

// ---------------------------------------------------------------------------------------------
// SSE + event application
// ---------------------------------------------------------------------------------------------

export type HttpEvent =
  | { type: "headers"; status: number; headers: Headers }
  | { type: "data"; data: Uint8Array };

/** Parse a `text/event-stream` body into AG-UI event objects (data lines only). */
export async function* parseSse(response: Response): AsyncGenerator<BaseEvent> {
  const body = response.body;
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) {
          try {
            yield JSON.parse(data) as BaseEvent;
          } catch {
            // A malformed frame is skipped rather than ending the stream.
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) {
      try {
        yield JSON.parse(tail.slice(5).trimStart()) as BaseEvent;
      } catch {
        // Ignored as above.
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** An assistant message in mutable form: the client mutates text and tool calls as events stream. */
type MutableAssistant = {
  id: string;
  role: "assistant";
  content?: string;
  toolCalls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
  [key: string]: unknown;
};

function mutableAssistant(
  messages: AgentMessage[],
  id: string,
): MutableAssistant {
  const found = messages.find((message) => message.id === id) as
    | MutableAssistant
    | undefined;
  return found as MutableAssistant;
}

/** Apply one AG-UI event to the agent's message list and state, as the retired client did. */
export function applyEvent(
  agent: ProxiedAgent,
  event: BaseEvent,
): { messagesChanged: boolean; stateChanged: boolean } {
  let messagesChanged = false;
  let stateChanged = false;
  const messages = agent.messages;
  switch (event.type) {
    case "TEXT_MESSAGE_START": {
      const id = String(event.messageId ?? "");
      if (id && !messages.some((m) => m.id === id)) {
        messages.push({ id, role: "assistant", content: "" });
        messagesChanged = true;
      }
      break;
    }
    case "TEXT_MESSAGE_CONTENT": {
      const id = String(event.messageId ?? "");
      const delta = typeof event.delta === "string" ? event.delta : "";
      const message = mutableAssistant(messages, id);
      if (message) {
        message.content =
          (typeof message.content === "string" ? message.content : "") + delta;
      } else if (id) {
        messages.push({ id, role: "assistant", content: delta });
      }
      messagesChanged = true;
      break;
    }
    case "TEXT_MESSAGE_END":
      messagesChanged = true;
      break;
    case "TEXT_MESSAGE_CHUNK": {
      const id = String(event.messageId ?? "");
      const delta = typeof event.delta === "string" ? event.delta : "";
      const message = mutableAssistant(messages, id);
      if (message) {
        message.content =
          (typeof message.content === "string" ? message.content : "") + delta;
      } else if (id) {
        messages.push({ id, role: "assistant", content: delta });
      }
      messagesChanged = true;
      break;
    }
    case "TOOL_CALL_START": {
      const toolCallId = String(event.toolCallId ?? "");
      const parentId = String(event.parentMessageId ?? "");
      let parent = mutableAssistant(messages, parentId);
      if (!parent) {
        parent = {
          id: parentId || `assistant-${toolCallId}`,
          role: "assistant",
          content: "",
        };
        messages.push(parent as unknown as AgentMessage);
      }
      parent.toolCalls ??= [];
      if (!parent.toolCalls.some((call) => call.id === toolCallId)) {
        parent.toolCalls.push({
          id: toolCallId,
          type: "function",
          function: { name: String(event.toolCallName ?? ""), arguments: "" },
        });
      }
      messagesChanged = true;
      break;
    }
    case "TOOL_CALL_ARGS": {
      const toolCallId = String(event.toolCallId ?? "");
      const delta = typeof event.delta === "string" ? event.delta : "";
      for (const message of messages) {
        const assistant = message as MutableAssistant;
        const call = assistant.toolCalls?.find((c) => c.id === toolCallId);
        if (call) {
          call.function.arguments += delta;
          break;
        }
      }
      messagesChanged = true;
      break;
    }
    case "TOOL_CALL_END":
      messagesChanged = true;
      break;
    case "TOOL_CALL_RESULT": {
      const toolCallId = String(event.toolCallId ?? "");
      const id = String(event.messageId ?? `result-${toolCallId}`);
      const existing = messages.find((m) => m.id === id);
      const message = {
        id,
        role: "tool" as const,
        toolCallId,
        content:
          typeof event.content === "string"
            ? event.content
            : (event.content ?? ""),
      } as unknown as AgentMessage;
      if (existing) Object.assign(existing, message);
      else messages.push(message);
      messagesChanged = true;
      break;
    }
    case "MESSAGES_SNAPSHOT": {
      const snapshot = Array.isArray(event.messages)
        ? (event.messages as AgentMessage[])
        : [];
      agent.messages = snapshot.map((message) => structuredClone(message));
      messagesChanged = true;
      break;
    }
    case "STATE_SNAPSHOT":
      agent.state = (event.snapshot ?? {}) as Record<string, unknown>;
      stateChanged = true;
      break;
    case "STATE_DELTA": {
      const delta = Array.isArray(event.delta)
        ? (event.delta as Record<string, unknown>[])
        : [];
      agent.state = applyJsonPatch(agent.state ?? {}, delta);
      stateChanged = true;
      break;
    }
    case "RUN_FINISHED": {
      const outcome = event.outcome as
        | { type?: string; interrupts?: unknown[] }
        | undefined;
      if (outcome?.type === "interrupt" && Array.isArray(outcome.interrupts)) {
        agent.pendingInterrupts = outcome.interrupts;
      } else if (outcome?.type === "success" || !outcome) {
        agent.pendingInterrupts = [];
      }
      break;
    }
    default:
      break;
  }
  return { messagesChanged, stateChanged };
}

function applyJsonPatch(
  state: Record<string, unknown>,
  delta: Record<string, unknown>[],
): Record<string, unknown> {
  const next = structuredClone(state) as Record<string, unknown>;
  for (const operation of delta) {
    const path = String(operation.path ?? "");
    const segments = path.split("/").filter(Boolean);
    if (segments.length === 0) continue;
    let target: Record<string, unknown> = next;
    for (const segment of segments.slice(0, -1)) {
      const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
      if (typeof target[key] !== "object" || target[key] === null) {
        target[key] = {};
      }
      target = target[key] as Record<string, unknown>;
    }
    const last = (segments[segments.length - 1] ?? "")
      .replace(/~1/g, "/")
      .replace(/~0/g, "~");
    if (operation.op === "remove") delete target[last];
    else target[last] = operation.value;
  }
  return next;
}

/** A partial JSON parse: as much as is valid, or `{}`. */
export function partialJsonParse(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    // Try progressively shorter prefixes — cheap and good enough for streaming args.
    for (let end = raw.length - 1; end > 0; end -= 1) {
      try {
        const parsed = JSON.parse(raw.slice(0, end));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Keep trimming.
      }
    }
    return {};
  }
}

/** Flatten AG-UI content (string or parts) into plain text. */
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (
        part &&
        typeof part === "object" &&
        "text" in part &&
        typeof part.text === "string"
      ) {
        return part.text;
      }
      return "";
    })
    .join("");
}

// ---------------------------------------------------------------------------------------------
// The proxied agent
// ---------------------------------------------------------------------------------------------

export type ProxiedAgentConfig = {
  runtimeUrl: string;
  agentId: string;
  runtimeAgentId?: string;
  description?: string;
  headers?: Record<string, string>;
  credentials?: RequestCredentials;
  capabilities?: unknown;
  runtimeMode?: "intelligence" | "sse" | "pending";
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  messageFilter?: (
    messages: AgentMessage[],
    context: { agentId: string },
  ) => AgentMessage[];
};

/**
 * One agent on the runtime, addressed over HTTP. The browser's agent: holds the thread's messages
 * and state, streams a run from `POST /agent/:id/run`, replays a thread from `connect`, and stops a
 * run through `POST /agent/:id/stop/:threadId`.
 */
export class ProxiedAgent {
  readonly agentId: string;
  readonly runtimeAgentId: string;
  readonly description: string;
  readonly runtimeUrl: string;
  runtimeMode: "intelligence" | "sse" | "pending";
  capabilities?: unknown;
  headers: Record<string, string>;
  credentials?: RequestCredentials;
  threadId = "";
  messages: AgentMessage[] = [];
  state: Record<string, unknown> = {};
  pendingInterrupts: unknown[] = [];
  isRunning = false;
  subscribers: AgentSubscriber[] = [];
  private readonly fetchImpl: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  private activeAbort?: AbortController;
  private activeRun?: { threadId: string; runId: string };
  private readonly messageFilter?: ProxiedAgentConfig["messageFilter"];

  constructor(config: ProxiedAgentConfig) {
    this.agentId = config.agentId;
    this.runtimeAgentId = config.runtimeAgentId ?? config.agentId;
    this.description = config.description ?? "";
    this.runtimeUrl = config.runtimeUrl.replace(/\/$/, "");
    this.runtimeMode = config.runtimeMode ?? "sse";
    this.capabilities = config.capabilities;
    this.headers = { ...(config.headers ?? {}) };
    this.credentials = config.credentials;
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
    this.messageFilter = config.messageFilter;
  }

  subscribe(subscriber: AgentSubscriber): { unsubscribe: () => void } {
    this.subscribers.push(subscriber);
    return {
      unsubscribe: () => {
        this.subscribers = this.subscribers.filter(
          (entry) => entry !== subscriber,
        );
      },
    };
  }

  addMessage(message: AgentMessage): void {
    this.messages.push(message);
    for (const subscriber of this.subscribers) {
      void subscriber.onNewMessage?.({ message });
    }
  }

  setMessages(messages: AgentMessage[]): void {
    this.messages = [...messages];
    this.notifyMessagesChanged();
  }

  setState(state: Record<string, unknown>): void {
    this.state = state ?? {};
    this.notifyStateChanged();
  }

  private notifyMessagesChanged(): void {
    for (const subscriber of this.subscribers) {
      void subscriber.onMessagesChanged?.({
        messages: this.messages,
        state: this.state,
        agent: this,
      });
    }
  }

  private notifyStateChanged(): void {
    for (const subscriber of this.subscribers) {
      void subscriber.onStateChanged?.({
        state: this.state,
        messages: this.messages,
        agent: this,
      });
    }
  }

  private prepareInput(parameters?: {
    runId?: string;
    tools?: RunAgentInput["tools"];
    context?: RunAgentInput["context"];
    forwardedProps?: Record<string, unknown>;
    resume?: RunAgentInput["resume"];
  }): RunAgentInput {
    const filtered = this.messageFilter
      ? this.messageFilter(structuredClone(this.messages), {
          agentId: this.agentId,
        })
      : this.messages;
    return {
      threadId: this.threadId,
      runId: parameters?.runId ?? randomUUID(),
      messages: structuredClone(filtered),
      state: structuredClone(this.state ?? {}),
      tools: parameters?.tools ?? [],
      context: parameters?.context ?? [],
      forwardedProps: parameters?.forwardedProps ?? {},
      ...(parameters?.resume !== undefined
        ? { resume: parameters.resume }
        : {}),
    };
  }

  private requestInit(input: RunAgentInput, signal: AbortSignal): RequestInit {
    return {
      method: "POST",
      headers: {
        ...this.headers,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(input),
      signal,
      ...(this.credentials ? { credentials: this.credentials } : {}),
    };
  }

  private runUrl(): string {
    return `${this.runtimeUrl}/agent/${encodeURIComponent(this.runtimeAgentId)}/run`;
  }

  private connectUrl(): string {
    return `${this.runtimeUrl}/agent/${encodeURIComponent(this.runtimeAgentId)}/connect`;
  }

  private async stream(
    url: string,
    input: RunAgentInput,
    subscriber: AgentSubscriber | undefined,
    mode: "run" | "connect",
  ): Promise<void> {
    this.activeAbort = new AbortController();
    const signal = this.activeAbort.signal;
    this.isRunning = true;
    this.activeRun =
      mode === "run"
        ? { threadId: input.threadId, runId: input.runId }
        : undefined;
    const allSubscribers = [
      ...this.subscribers,
      ...(subscriber ? [subscriber] : []),
    ];
    const emit = async (event: BaseEvent) => {
      const applied = applyEvent(this, event);
      if (event.type === "RUN_STARTED") {
        for (const s of allSubscribers) {
          await s.onRunStartedEvent?.({
            input,
            event: event as RunStartedEvent,
            messages: this.messages,
            state: this.state,
            agent: this,
          });
        }
      }
      for (const s of allSubscribers) {
        s.onEvent?.({ event });
      }
      if (event.type === "RUN_FINISHED") {
        for (const s of allSubscribers) {
          await s.onRunFinishedEvent?.({
            input,
            event: event as RunFinishedEvent,
            messages: this.messages,
            state: this.state,
            agent: this,
          });
        }
      }
      if (event.type === "RUN_ERROR") {
        for (const s of allSubscribers) {
          await s.onRunErrorEvent?.({
            input,
            event: event as RunErrorEvent,
            messages: this.messages,
            state: this.state,
            agent: this,
          });
        }
      }
      if (applied.messagesChanged) this.notifyMessagesChanged();
      if (applied.stateChanged) this.notifyStateChanged();
    };
    try {
      for (const s of allSubscribers) {
        await s.onRunInitialized?.({
          input,
          messages: this.messages,
          state: this.state,
          agent: this,
        });
      }
      const response = await this.fetchImpl(
        url,
        this.requestInit(input, signal),
      );
      if (response.status === 409) {
        const error = new Error(`Thread ${input.threadId} is locked`);
        error.name = "AgentThreadLockedError";
        throw error;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(text || response.statusText || String(response.status));
      }
      if (response.status === 204) {
        return;
      }
      if (mode === "connect") {
        await emit({
          type: EventType.MESSAGES_SNAPSHOT,
          messages: [],
        } as unknown as BaseEvent);
        await emit({
          type: EventType.STATE_SNAPSHOT,
          snapshot: {},
        } as unknown as BaseEvent);
      }
      for await (const event of parseSse(response)) {
        await emit(event);
      }
    } catch (error) {
      if (signal.aborted) return;
      for (const s of allSubscribers) {
        await s.onRunFailed?.({ error, agent: this });
      }
      throw error;
    } finally {
      this.isRunning = false;
      this.activeRun = undefined;
      if (this.activeAbort?.signal === signal) this.activeAbort = undefined;
    }
  }

  async runAgent(
    parameters?: {
      runId?: string;
      tools?: RunAgentInput["tools"];
      context?: RunAgentInput["context"];
      forwardedProps?: Record<string, unknown>;
      resume?: RunAgentInput["resume"];
    },
    subscriber?: AgentSubscriber,
  ): Promise<{ result: unknown; newMessages: AgentMessage[] }> {
    const before = new Set(this.messages.map((message) => message.id));
    const input = this.prepareInput(parameters);
    await this.stream(this.runUrl(), input, subscriber, "run");
    return {
      result: undefined,
      newMessages: this.messages.filter((message) => !before.has(message.id)),
    };
  }

  async connectAgent(
    parameters?: {
      runId?: string;
      tools?: RunAgentInput["tools"];
      context?: RunAgentInput["context"];
      forwardedProps?: Record<string, unknown>;
    },
    subscriber?: AgentSubscriber,
  ): Promise<{ result: unknown; newMessages: AgentMessage[] }> {
    const input = this.prepareInput(parameters);
    await this.stream(this.connectUrl(), input, subscriber, "connect");
    return { result: undefined, newMessages: [] };
  }

  /** End the in-flight stream (a reconnect or a thread switch tears the old stream down). */
  async detachActiveRun(): Promise<void> {
    this.activeAbort?.abort();
    this.activeAbort = undefined;
    this.isRunning = false;
  }

  /** Stop the run on the wire, then locally. */
  abortRun(): void {
    const runId =
      this.activeRun?.threadId === this.threadId
        ? this.activeRun.runId
        : undefined;
    if (this.agentId && this.threadId && typeof fetch !== "undefined") {
      const stopUrl = `${this.runtimeUrl}/agent/${encodeURIComponent(this.runtimeAgentId)}/stop/${encodeURIComponent(this.threadId)}`;
      void this.fetchImpl(stopUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.headers },
        ...(runId === undefined ? {} : { body: JSON.stringify({ runId }) }),
        ...(this.credentials ? { credentials: this.credentials } : {}),
      }).catch(() => {});
    }
    this.activeAbort?.abort();
  }

  clone(): ProxiedAgent {
    const cloned = new ProxiedAgent({
      runtimeUrl: this.runtimeUrl,
      agentId: this.agentId,
      runtimeAgentId: this.runtimeAgentId,
      description: this.description,
      headers: { ...this.headers },
      ...(this.credentials ? { credentials: this.credentials } : {}),
      capabilities: this.capabilities,
      runtimeMode: this.runtimeMode,
      fetch: this.fetchImpl,
      ...(this.messageFilter ? { messageFilter: this.messageFilter } : {}),
    });
    cloned.threadId = this.threadId;
    cloned.setState(structuredClone(this.state ?? {}));
    cloned.setMessages(structuredClone(this.messages));
    cloned.pendingInterrupts = structuredClone(this.pendingInterrupts);
    return cloned;
  }
}

// ---------------------------------------------------------------------------------------------
// The core: registry + tool execution + run loop
// ---------------------------------------------------------------------------------------------

export type CopilotKitCoreConfig = {
  runtimeUrl?: string;
  headers?: Record<string, string> | (() => Record<string, string>);
  credentials?: RequestCredentials;
  properties?: Record<string, unknown>;
  agents__unsafe_dev_only?: Record<string, ProxiedAgent>;
  tools?: FrontendTool<Record<string, unknown>>[];
  renderToolCalls?: ReactToolCallRenderer[];
  renderActivityMessages?: ActivityRenderer[];
  defaultThrottleMs?: number;
  onError?: (event: {
    error: Error;
    code: CopilotKitCoreErrorCode;
    context: Record<string, unknown>;
  }) => void;
};

type Subscriber = {
  onAgentsChanged?: () => void;
  onRenderToolCallsChanged?: () => void;
  onToolExecutionStart?: (event: {
    toolCallId: string;
    agentId: string;
    toolName: string;
    args: unknown;
  }) => void;
  onToolExecutionEnd?: (event: {
    toolCallId: string;
    agentId: string;
    toolName: string;
    result: string;
    error?: string;
  }) => void;
  onError?: (event: {
    error: Error;
    code: CopilotKitCoreErrorCode;
    context: Record<string, unknown>;
  }) => void;
  onRunStarted?: (event: { agent: ProxiedAgent }) => void;
  onRunFinished?: (event: { agent: ProxiedAgent }) => void;
};

const DEFAULT_AGENT_ID = "default";

export class CopilotKitCore {
  runtimeUrl?: string;
  headers: Record<string, string>;
  credentials?: RequestCredentials;
  properties: Record<string, unknown>;
  defaultThrottleMs?: number;
  agents: Record<string, ProxiedAgent> = {};
  private localAgents: Record<string, ProxiedAgent> = {};
  private remoteAgents: Record<string, ProxiedAgent> = {};
  private tools: FrontendTool<Record<string, unknown>>[] = [];
  private renderToolCalls: ReactToolCallRenderer[];
  private renderActivityMessages: ActivityRenderer[];
  private subscribers = new Set<Subscriber>();
  private executing = new Set<string>();
  private readonly config: CopilotKitCoreConfig;
  private runDepth = 0;
  private runAbort?: AbortController;

  constructor(config: CopilotKitCoreConfig) {
    this.config = config;
    this.runtimeUrl = config.runtimeUrl?.replace(/\/$/, "");
    this.headers = resolveHeaders(config.headers);
    this.credentials = config.credentials;
    this.properties = { ...(config.properties ?? {}) };
    this.defaultThrottleMs = config.defaultThrottleMs;
    this.tools = [...(config.tools ?? [])];
    this.renderToolCalls = [...(config.renderToolCalls ?? [])];
    this.renderActivityMessages = [...(config.renderActivityMessages ?? [])];
    this.localAgents = { ...(config.agents__unsafe_dev_only ?? {}) };
    this.agents = { ...this.localAgents };
    if (config.onError) {
      this.subscribers.add({ onError: config.onError });
    }
  }

  subscribe(subscriber: Subscriber): { unsubscribe: () => void } {
    this.subscribers.add(subscriber);
    return { unsubscribe: () => this.subscribers.delete(subscriber) };
  }

  private emitError(
    error: unknown,
    code: CopilotKitCoreErrorCode,
    context: Record<string, unknown> = {},
  ): void {
    const normalized =
      error instanceof Error ? error : new Error(String(error));
    for (const subscriber of this.subscribers) {
      try {
        subscriber.onError?.({ error: normalized, code, context });
      } catch {
        // A subscriber's error handler is an observer.
      }
    }
    this.config.onError?.({ error: normalized, code, context });
  }

  getAgent(id: string): ProxiedAgent | undefined {
    return this.agents[id];
  }

  /** Alias the app's tests reach for: the agents the runtime currently knows about. */
  getAgents(): Record<string, ProxiedAgent> {
    return this.agents;
  }

  setHeaders(headers: Record<string, string>): void {
    this.headers = { ...headers };
    for (const agent of Object.values(this.agents)) {
      agent.headers = { ...agent.headers, ...this.headers };
    }
  }

  setProperties(properties: Record<string, unknown>): void {
    this.properties = { ...properties };
  }

  // ---- application context (reaches built-in agents as input.context) ----

  private contexts = new Map<
    string,
    { description: string; value: string; agentIds?: string[] }
  >();

  addContext(context: {
    description: string;
    value: string;
    agentIds?: string[];
  }): string {
    const id = randomUUID();
    this.contexts.set(id, context);
    return id;
  }

  removeContext(id: string): void {
    this.contexts.delete(id);
  }

  private contextFor(
    agentId?: string,
  ): { description: string; value: string }[] {
    return [...this.contexts.values()]
      .filter(
        (entry) =>
          !entry.agentIds ||
          (agentId !== undefined && entry.agentIds.includes(agentId)),
      )
      .map((entry) => ({ description: entry.description, value: entry.value }));
  }

  // ---- agents ----

  /** Replay a thread through `connect`, returning what the runtime sent. */
  async connectAgent(params: {
    agent: ProxiedAgent;
    forwardedProps?: Record<string, unknown>;
  }): Promise<{
    result: unknown;
    newMessages: AgentMessage[];
  }> {
    const { agent } = params;
    return agent.connectAgent({
      tools: this.buildFrontendTools(agent.agentId) as RunAgentInput["tools"],
      context: this.contextFor(agent.agentId) as RunAgentInput["context"],
      forwardedProps: { ...this.properties, ...(params.forwardedProps ?? {}) },
    });
  }

  /** Discover the runtime's agents from `GET /info`. */
  async connectRuntime(): Promise<void> {
    if (!this.runtimeUrl || typeof fetch === "undefined") return;
    try {
      const response = await fetch(`${this.runtimeUrl}/info`, {
        headers: { ...this.headers },
        ...(this.credentials ? { credentials: this.credentials } : {}),
      });
      if (!response.ok)
        throw new Error(
          `Runtime info request failed with status ${response.status}`,
        );
      const info = (await response.json()) as {
        agents?: Record<
          string,
          { description?: string; capabilities?: unknown }
        >;
        mode?: string;
      };
      const next: Record<string, ProxiedAgent> = {};
      for (const [id, entry] of Object.entries(info.agents ?? {})) {
        const existing = this.remoteAgents[id];
        const agent =
          existing ??
          new ProxiedAgent({
            runtimeUrl: this.runtimeUrl,
            agentId: id,
            description: entry.description ?? "",
            capabilities: entry.capabilities,
            headers: { ...this.headers },
            ...(this.credentials ? { credentials: this.credentials } : {}),
            runtimeMode: info.mode === "intelligence" ? "intelligence" : "sse",
          });
        if (existing) {
          existing.headers = { ...this.headers };
          existing.capabilities = entry.capabilities;
        }
        next[id] = agent;
      }
      this.remoteAgents = next;
      this.agents = { ...this.localAgents, ...this.remoteAgents };
      for (const subscriber of this.subscribers) subscriber.onAgentsChanged?.();
    } catch (error) {
      this.emitError(error, "runtime_info_fetch_failed", {
        runtimeUrl: this.runtimeUrl,
      });
    }
  }

  /** Register a local agent whose outbound requests route to `runtimeAgentId`. */
  registerProxiedAgent(input: { agentId: string; runtimeAgentId: string }): {
    agent: ProxiedAgent;
    unregister: () => void;
  } {
    if (Object.hasOwn(this.agents, input.agentId)) {
      throw new Error(`Agent '${input.agentId}' is already registered.`);
    }
    const agent = new ProxiedAgent({
      runtimeUrl: this.runtimeUrl ?? "",
      agentId: input.agentId,
      runtimeAgentId: input.runtimeAgentId,
      headers: { ...this.headers },
      ...(this.credentials ? { credentials: this.credentials } : {}),
      runtimeMode:
        this.remoteAgents[input.runtimeAgentId]?.runtimeMode ?? "sse",
    });
    this.localAgents[input.agentId] = agent;
    this.agents = { ...this.localAgents, ...this.remoteAgents };
    for (const subscriber of this.subscribers) subscriber.onAgentsChanged?.();
    return {
      agent,
      unregister: () => {
        if (this.localAgents[input.agentId] === agent) {
          delete this.localAgents[input.agentId];
          this.agents = { ...this.localAgents, ...this.remoteAgents };
          for (const subscriber of this.subscribers)
            subscriber.onAgentsChanged?.();
        }
      },
    };
  }

  // ---- tools ----

  addTool(tool: FrontendTool<Record<string, unknown>>): void {
    this.tools = [
      ...this.tools.filter(
        (entry) =>
          !(entry.name === tool.name && entry.agentId === tool.agentId),
      ),
      tool,
    ];
  }

  removeTool(name: string, agentId?: string): void {
    this.tools = this.tools.filter(
      (entry) => !(entry.name === name && entry.agentId === agentId),
    );
  }

  getTool(params: {
    toolName: string;
    agentId?: string;
  }): FrontendTool<Record<string, unknown>> | undefined {
    return this.tools.find(
      (entry) =>
        entry.name === params.toolName &&
        (!entry.agentId || entry.agentId === params.agentId),
    );
  }

  /** The tools offered to the model for one agent: names, descriptions and JSON schemas. */
  buildFrontendTools(
    agentId?: string,
  ): { name: string; description: string; parameters: unknown }[] {
    return this.tools
      .filter(
        (tool) =>
          tool.name !== "*" &&
          tool.available !== false &&
          tool.available !== "disabled" &&
          (!tool.agentId || tool.agentId === agentId),
      )
      .map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        parameters: toolSchema(tool.parameters),
      }));
  }

  // ---- renderers ----

  getRenderToolCalls(): readonly ReactToolCallRenderer[] {
    return this.renderToolCalls;
  }

  addHookRenderToolCall(entry: ReactToolCallRenderer): void {
    this.renderToolCalls = [
      ...this.renderToolCalls.filter(
        (existing) =>
          !(existing.name === entry.name && existing.agentId === entry.agentId),
      ),
      entry,
    ];
    for (const subscriber of this.subscribers)
      subscriber.onRenderToolCallsChanged?.();
  }

  removeHookRenderToolCall(name: string, agentId?: string): void {
    this.renderToolCalls = this.renderToolCalls.filter(
      (existing) => !(existing.name === name && existing.agentId === agentId),
    );
    for (const subscriber of this.subscribers)
      subscriber.onRenderToolCallsChanged?.();
  }

  getRenderActivityMessages(): readonly ActivityRenderer[] {
    return this.renderActivityMessages;
  }

  /** Register an activity renderer at runtime (the provider's A2UI surface does this). */
  addHookRenderActivityMessage(entry: ActivityRenderer): void {
    this.renderActivityMessages = [
      ...this.renderActivityMessages.filter(
        (existing) =>
          !(
            existing.activityType === entry.activityType &&
            existing.agentId === entry.agentId
          ),
      ),
      entry,
    ];
  }

  removeHookRenderActivityMessage(
    activityType: string,
    agentId?: string,
  ): void {
    this.renderActivityMessages = this.renderActivityMessages.filter(
      (existing) =>
        !(
          existing.activityType === activityType && existing.agentId === agentId
        ),
    );
  }

  // ---- execution ----

  private async executeTool(
    tool: FrontendTool<Record<string, unknown>>,
    toolCall: ToolCall,
    agent: ProxiedAgent,
    signal: AbortSignal | undefined,
  ): Promise<{ content: string; error?: string }> {
    for (const subscriber of this.subscribers) {
      subscriber.onToolExecutionStart?.({
        toolCallId: toolCall.id,
        agentId: agent.agentId,
        toolName: toolCall.function.name,
        args: partialJsonParse(toolCall.function.arguments),
      });
    }
    let error: string | undefined;
    let content = "";
    try {
      if (!tool.handler) throw new Error(`Tool '${tool.name}' has no handler.`);
      const args = partialJsonParse(toolCall.function.arguments);
      const result = await tool.handler(args, { toolCall, agent, signal });
      content =
        typeof result === "string" ? result : JSON.stringify(result ?? null);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      content = `Error: ${error}`;
      this.emitError(caught, "tool_handler_failed", { toolName: tool.name });
    }
    for (const subscriber of this.subscribers) {
      subscriber.onToolExecutionEnd?.({
        toolCallId: toolCall.id,
        agentId: agent.agentId,
        toolName: toolCall.function.name,
        result: error ? "" : content,
        ...(error ? { error } : {}),
      });
    }
    return { content, ...(error ? { error } : {}) };
  }

  /** Run the agent, executing frontend tools the run calls and following up while needed. */
  async runAgent(params: {
    agent: ProxiedAgent;
    forwardedProps?: Record<string, unknown>;
    resume?: RunAgentInput["resume"];
    runId?: string;
  }): Promise<{ result: unknown; newMessages: AgentMessage[] }> {
    const { agent } = params;
    const isTopLevel = this.runDepth === 0;
    let originalAbort: (() => void) | undefined;
    if (isTopLevel) {
      this.runAbort = new AbortController();
      const controller = this.runAbort;
      originalAbort = agent.abortRun.bind(agent);
      agent.abortRun = () => {
        controller.abort();
        originalAbort?.();
      };
      for (const subscriber of this.subscribers)
        subscriber.onRunStarted?.({ agent });
    }
    this.runDepth += 1;
    const signal = this.runAbort?.signal;
    try {
      const result = await agent.runAgent(
        {
          ...(params.runId !== undefined ? { runId: params.runId } : {}),
          ...(params.resume !== undefined ? { resume: params.resume } : {}),
          tools: this.buildFrontendTools(
            agent.agentId,
          ) as RunAgentInput["tools"],
          context: this.contextFor(agent.agentId) as RunAgentInput["context"],
          forwardedProps: {
            ...this.properties,
            ...(params.forwardedProps ?? {}),
          },
        },
        {
          onRunErrorEvent: ({ event }) => {
            if (signal?.aborted) return;
            this.emitError(
              new Error(String(event.message ?? "Agent run error")),
              "agent_run_error_event",
              {
                agentId: agent.agentId,
                event,
              },
            );
          },
          onRunFailed: ({ error }) => {
            if (signal?.aborted) return;
            this.emitError(error, "agent_run_failed", {
              agentId: agent.agentId,
            });
          },
        },
      );
      let needsFollowUp = false;
      const newMessages = result.newMessages;
      for (const message of newMessages) {
        if (message.role !== "assistant") continue;
        for (const toolCall of message.toolCalls ?? []) {
          const tool = this.getTool({
            toolName: toolCall.function.name,
            agentId: agent.agentId,
          });
          if (!tool?.handler || !tool.handler) continue;
          const executionKey = JSON.stringify([agent.threadId, toolCall.id]);
          if (signal?.aborted || this.executing.has(executionKey)) continue;
          if (
            agent.messages.some(
              (m) => m.role === "tool" && m.toolCallId === toolCall.id,
            )
          )
            continue;
          this.executing.add(executionKey);
          try {
            const outcome = await this.executeTool(
              tool,
              toolCall,
              agent,
              signal,
            );
            const messageIndex = agent.messages.findIndex(
              (m) => m.id === message.id,
            );
            const insertAt =
              messageIndex === -1
                ? agent.messages.length
                : (() => {
                    let at = messageIndex + 1;
                    while (
                      at < agent.messages.length &&
                      agent.messages[at]?.role === "tool"
                    )
                      at += 1;
                    return at;
                  })();
            agent.messages.splice(insertAt, 0, {
              id: randomUUID(),
              role: "tool",
              toolCallId: toolCall.id,
              content: outcome.content,
            });
            if (!outcome.error && tool.followUp !== false) needsFollowUp = true;
          } finally {
            this.executing.delete(executionKey);
          }
        }
      }
      if (needsFollowUp && !signal?.aborted) {
        await this.runAgent({
          agent,
          ...(params.forwardedProps
            ? { forwardedProps: params.forwardedProps }
            : {}),
        });
      }
      return { result: result.result, newMessages };
    } catch (error) {
      this.emitError(error, "agent_run_failed", { agentId: agent.agentId });
      return { result: undefined, newMessages: [] };
    } finally {
      this.runDepth -= 1;
      if (isTopLevel && originalAbort) {
        agent.abortRun = originalAbort;
        for (const subscriber of this.subscribers)
          subscriber.onRunFinished?.({ agent });
      }
    }
  }

  stopAgent(params: { agent: ProxiedAgent }): void {
    params.agent.abortRun();
  }
}

function resolveHeaders(
  headers: Record<string, string> | (() => Record<string, string>) | undefined,
): Record<string, string> {
  if (!headers) return {};
  return typeof headers === "function" ? headers() : { ...headers };
}

function toolSchema(parameters: unknown): unknown {
  if (!parameters || typeof parameters !== "object")
    return { type: "object", properties: {} };
  const schema = parameters as {
    "~standard"?: { vendor?: string };
    toJSONSchema?: () => Record<string, unknown>;
  };
  if (
    schema["~standard"]?.vendor === "zod" &&
    typeof schema.toJSONSchema === "function"
  ) {
    try {
      const json = schema.toJSONSchema();
      delete json.$schema;
      return json;
    } catch {
      // Fall through to the empty schema.
    }
  }
  return { type: "object", properties: {} };
}

export { DEFAULT_AGENT_ID };
