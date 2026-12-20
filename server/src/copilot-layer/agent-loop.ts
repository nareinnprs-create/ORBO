/**
 * Wave 3 module 6 — agent-loop.
 *
 * Self-owned replacement for the third-party runtime's built-in agent: the model-calling loop that
 * turns an AG-UI `RunAgentInput` into an AG-UI event stream, with server-side tools, the AI SDK
 * `streamText` transport, and the two wrappers the copilot layer builds around it:
 * `BuiltInAgentWithSaneHistory` (history sanitation, attachment inlining, approval context) and
 * `RunBuiltAgent` (per-run rebuild: tool narrowing, handoff, plan model, learned skills).
 *
 * The `ai` SDK and the `@ai-sdk/*` providers are direct server dependencies, imported lazily
 * through `resolveRuntimePeer` so a server that only runs remote Bots never loads them and a
 * missing package names itself.
 *
 * Wire behaviour is the retired `BuiltInAgent`'s, restated: the same event sequence (RUN_STARTED,
 * TEXT_MESSAGE_*, TOOL_CALL_*, REASONING_*, STATE_*, RUN_FINISHED / RUN_ERROR), the same tool-input
 * validation, the same resume handling and the same abort semantics.
 */
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { AbstractAgent, EventType, PROTOCOL_VERSION } from "@ag-ui/client";
import { Observable } from "rxjs";
import { z } from "zod";

// ---------------------------------------------------------------------------------------------
// Runtime peers
// ---------------------------------------------------------------------------------------------

/**
 * The `ai` SDK and provider adapters are direct server dependencies now (they used to be reachable
 * only through the retired runtime's dependency closure). They are still imported lazily so a
 * server that only uses remote Bots never loads the AI SDK, and a missing package names itself.
 */
async function resolveRuntimePeer<T = Record<string, unknown>>(
  specifier: string,
): Promise<T> {
  return (await import(specifier)) as T;
}

// ---------------------------------------------------------------------------------------------
// Public configuration types
// ---------------------------------------------------------------------------------------------

/** A server-side tool the loop may call. Zod schemas are what the app builds today. */
export type AgentTool = {
  name: string;
  description?: string;
  parameters: z.ZodType;
  execute: (
    args: unknown,
    execution?: { toolCallId?: string },
  ) => Promise<unknown>;
  interrupt?: boolean;
  interruptReason?: string;
  interruptMessage?: string;
};

export type AgentInterrupt = {
  id: string;
  toolCallId: string;
  reason: string;
  message?: string;
};

/** What the loop needs to run a model turn. Matches what `builtInAgentConfiguration` builds. */
export type AgentLoopConfig =
  | {
      type: "custom";
      factory: (context: {
        input: RunAgentInput;
        abortSignal: AbortSignal;
      }) => AsyncIterable<BaseEvent>;
    }
  | {
      model: string | object;
      prompt?: string;
      apiKey?: string;
      tools?: AgentTool[];
      maxSteps?: number;
      forwardSystemMessages?: boolean;
      forwardDeveloperMessages?: boolean;
      temperature?: number;
      topP?: number;
      topK?: number;
      maxOutputTokens?: number;
      toolChoice?: unknown;
      providerOptions?: unknown;
      maxRetries?: number;
      seed?: number;
      presencePenalty?: number;
      frequencyPenalty?: number;
      stopSequences?: string[];
      capabilities?: Record<string, unknown>;
      /** G5: resolve the model through the owner's route before calling it, and record usage. */
      modelRouting?: AgentLoopModelRouting;
    };

/**
 * G5: model routing for one run. `resolve` returns the routed model spec (or null to keep the
 * configured one), and `record` is told the model actually called and the token usage reported.
 * `applyModelRoute` in `parity/chat-turn.ts` is the production implementation over
 * `ModelRouteStore`; the loop only knows these two seams.
 */
export type AgentLoopModelRouting = {
  resolve: (input: {
    ownerUserId: string;
    runId: string;
    threadId: string;
    taskClass: "default" | "cua" | "automation" | "fast" | "local";
  }) => Promise<{
    /** The routed model spec, e.g. `openai/gpt-5-mini`; null keeps the configured model. */
    model: string | null;
    /** The route's fallback chain after the chosen model, for the error path. */
    fallbacks: string[];
  } | null>;
  record: (input: {
    ownerUserId: string;
    runId: string;
    threadId: string;
    taskClass: "default" | "cua" | "automation" | "fast" | "local";
    model: string;
    inputTokens: number;
    outputTokens: number;
  }) => Promise<void>;
  ownerUserId: string;
  taskClass: "default" | "cua" | "automation" | "fast" | "local";
};

export type AgentLoopIdentity = { agentId?: string; description?: string };

// ---------------------------------------------------------------------------------------------
// Message conversion (AG-UI → AI SDK ModelMessage)
// ---------------------------------------------------------------------------------------------

type ContentPart = { type: string; [key: string]: unknown };

function parseToolArgs(raw: string): unknown {
  if (!raw || raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function convertUserContent(content: unknown): unknown {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: unknown[] = [];
  for (const raw of content) {
    const part = raw as ContentPart;
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
      continue;
    }
    const source = part.source as
      | { type?: string; value?: string; mimeType?: string }
      | undefined;
    if (!source || typeof source.value !== "string") continue;
    const media = part.type as string;
    if (media === "image") {
      if (source.type === "data") {
        parts.push({
          type: "image",
          image: source.value,
          mediaType: source.mimeType,
        });
      } else if (source.type === "url") {
        try {
          parts.push({
            type: "image",
            image: new URL(source.value),
            mediaType: source.mimeType,
          });
        } catch {
          // A URL the provider cannot parse is dropped, as the retired converter did.
        }
      }
    } else if (media === "audio" || media === "video" || media === "document") {
      if (source.type === "data") {
        parts.push({
          type: "file",
          data: source.value,
          mediaType: source.mimeType,
        });
      } else if (source.type === "url") {
        try {
          parts.push({
            type: "file",
            data: new URL(source.value),
            mediaType: source.mimeType ?? "application/octet-stream",
          });
        } catch {
          // Dropped for the reason above.
        }
      }
    }
  }
  return parts.length > 0 ? parts : "";
}

function toolResultOutput(content: unknown): unknown {
  if (typeof content === "string") return { type: "text", value: content };
  if (!Array.isArray(content)) return { type: "text", value: "" };
  const segments: string[] = [];
  const media: unknown[] = [];
  let open = false;
  for (const raw of content) {
    const part = raw as ContentPart;
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      if (open && segments.length > 0)
        segments[segments.length - 1] += part.text;
      else segments.push(part.text);
      open = true;
    } else {
      const source = part.source as
        | { type?: string; value?: string; mimeType?: string }
        | undefined;
      if (!source) continue;
      if (source.type === "url" && typeof source.value === "string") {
        segments.push(source.value);
        open = false;
      } else if (source.type === "data" && typeof source.value === "string") {
        media.push({
          type: "media",
          data: source.value,
          mediaType: source.mimeType,
        });
        open = false;
      }
    }
  }
  const text = segments.join("\n");
  if (media.length === 0) return { type: "text", value: text };
  return {
    type: "content",
    value: [...(text.length > 0 ? [{ type: "text", text }] : []), ...media],
  };
}

export function convertMessages(
  messages: readonly Message[],
  options: {
    forwardSystemMessages?: boolean;
    forwardDeveloperMessages?: boolean;
  } = {},
): unknown[] {
  const result: unknown[] = [];
  for (const message of messages) {
    if (message.role === "system" && options.forwardSystemMessages) {
      result.push({ role: "system", content: message.content ?? "" });
    } else if (
      message.role === "developer" &&
      options.forwardDeveloperMessages
    ) {
      result.push({ role: "system", content: message.content ?? "" });
    } else if (message.role === "assistant") {
      const parts: unknown[] = [];
      if (message.content) parts.push({ type: "text", text: message.content });
      for (const call of message.toolCalls ?? []) {
        parts.push({
          type: "tool-call",
          toolCallId: call.id,
          toolName: call.function.name,
          input: parseToolArgs(call.function.arguments),
        });
      }
      result.push({ role: "assistant", content: parts });
    } else if (message.role === "user") {
      result.push({
        role: "user",
        content: convertUserContent(message.content),
      });
    } else if (message.role === "tool") {
      let toolName = "unknown";
      for (const candidate of messages) {
        if (candidate.role !== "assistant") continue;
        for (const call of candidate.toolCalls ?? []) {
          if (call.id === message.toolCallId) {
            toolName = call.function.name;
            break;
          }
        }
      }
      result.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: message.toolCallId,
            toolName,
            output: toolResultOutput(message.content),
          },
        ],
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------------------------

function parseModelSpec(spec: string): { provider: string; model: string } {
  const trimmed = spec.trim();
  const separator = trimmed.search(/[:/]/);
  if (separator === -1) return { provider: trimmed.toLowerCase(), model: "" };
  return {
    provider: trimmed.slice(0, separator).toLowerCase(),
    model: trimmed.slice(separator + 1).trim(),
  };
}

/** Whether an OpenAI base URL should use Chat Completions (a proxy) rather than the Responses API. */
function usesChatCompletions(baseURL: string | undefined): boolean {
  const trimmed = baseURL?.trim();
  if (!trimmed) return false;
  try {
    new URL(trimmed);
  } catch {
    return false;
  }
  const host = new URL(trimmed).hostname.toLowerCase();
  if (host === "api.openai.com" || host.endsWith(".api.openai.com"))
    return false;
  if (host.endsWith(".openai.azure.com")) return false;
  return true;
}

let loggedChatRoute = false;

function openAIApiFor(baseURL: string | undefined): "responses" | "chat" {
  const raw = process.env.ORBO_OPENAI_API?.trim().toLowerCase();
  if (raw === "responses" || raw === "chat") return raw;
  if (!usesChatCompletions(baseURL)) return "responses";
  if (!loggedChatRoute) {
    loggedChatRoute = true;
    console.info(
      'OPENAI_BASE_URL is not an OpenAI or Azure host, so "openai/..." models use the Chat Completions API. Set ORBO_OPENAI_API=responses to override.',
    );
  }
  return "chat";
}

/**
 * Resolve a model specifier ("openai/gpt-5", "anthropic/claude-sonnet-4.5", "google/gemini-...")
 * or pass an already-built LanguageModel through. Mirrors the retired runtime's provider switch.
 */
export async function resolveModel(
  spec: string | object,
  apiKey?: string,
): Promise<unknown> {
  if (typeof spec !== "string") return spec;
  const { provider, model } = parseModelSpec(spec);
  if (!provider || !model) {
    throw new Error(
      `Invalid model string "${spec}". Use "openai/gpt-5", "anthropic/claude-sonnet-4.5", or "google/gemini-3.8-flash".`,
    );
  }
  switch (provider) {
    case "openai": {
      const { createOpenAI } = await resolveRuntimePeer<{
        createOpenAI: (config: Record<string, unknown>) => {
          (model: string): unknown;
          chat: (model: string) => unknown;
        };
      }>("@ai-sdk/openai");
      const openai = createOpenAI({
        apiKey: apiKey || process.env.OPENAI_API_KEY,
        baseURL: process.env.OPENAI_BASE_URL,
      });
      return openAIApiFor(process.env.OPENAI_BASE_URL) === "chat"
        ? openai.chat(model)
        : openai(model);
    }
    case "anthropic": {
      const { createAnthropic } = await resolveRuntimePeer<{
        createAnthropic: (
          config: Record<string, unknown>,
        ) => (model: string) => unknown;
      }>("@ai-sdk/anthropic");
      return createAnthropic({
        apiKey: apiKey || process.env.ANTHROPIC_API_KEY,
        baseURL: process.env.ANTHROPIC_BASE_URL,
      })(model);
    }
    case "google":
    case "gemini":
    case "google-gemini": {
      const { createGoogleGenerativeAI } = await resolveRuntimePeer<{
        createGoogleGenerativeAI: (
          config: Record<string, unknown>,
        ) => (model: string) => unknown;
      }>("@ai-sdk/google");
      return createGoogleGenerativeAI({
        apiKey: apiKey || process.env.GOOGLE_API_KEY,
        baseURL: process.env.GOOGLE_GENERATIVE_AI_BASE_URL,
      })(model);
    }
    case "minimax": {
      const { createOpenAI } = await resolveRuntimePeer<{
        createOpenAI: (
          config: Record<string, unknown>,
        ) => (model: string) => unknown;
      }>("@ai-sdk/openai");
      return createOpenAI({
        name: "minimax",
        apiKey: apiKey || process.env.MINIMAX_API_KEY,
        baseURL: process.env.MINIMAX_BASE_URL || "https://api.minimax.io/v1",
      })(model);
    }
    default:
      throw new Error(
        `Unknown provider "${provider}" in "${spec}". Supported: openai, anthropic, google (gemini).`,
      );
  }
}

// ---------------------------------------------------------------------------------------------
// Tool conversion
// ---------------------------------------------------------------------------------------------

type AiToolSet = Record<string, unknown>;

async function clientToolsToAi(
  tools:
    | readonly { name: string; description?: string; parameters?: unknown }[]
    | undefined,
): Promise<AiToolSet> {
  const { jsonSchema, tool } = await resolveRuntimePeer<{
    jsonSchema: (schema: unknown, options?: unknown) => unknown;
    tool: (definition: Record<string, unknown>) => unknown;
  }>("ai");
  const { Validator } = await resolveRuntimePeer<{
    Validator: new (
      schema: unknown,
      draft: string,
    ) => { validate: (value: unknown) => { valid: boolean } };
  }>("@cfworker/json-schema");
  const result: AiToolSet = {};
  for (const definition of tools ?? []) {
    const schema = (definition.parameters ?? {
      type: "object",
      properties: {},
    }) as Record<string, unknown>;
    const validator = new Validator(schema, "7");
    result[definition.name] = tool({
      description: definition.description,
      inputSchema: jsonSchema(schema, {
        validate: (value: unknown) =>
          validator.validate(value).valid
            ? { success: true, value }
            : {
                success: false,
                error: new Error(
                  `Invalid arguments for tool ${definition.name}`,
                ),
              },
      }),
    });
  }
  return result;
}

async function serverToolsToAi(
  tools: readonly AgentTool[] | undefined,
): Promise<AiToolSet> {
  const { tool } = await resolveRuntimePeer<{
    tool: (definition: Record<string, unknown>) => unknown;
  }>("ai");
  const result: AiToolSet = {};
  for (const definition of tools ?? []) {
    result[definition.name] = tool({
      description: definition.description,
      inputSchema: definition.parameters,
      execute: (args: unknown, options?: { toolCallId?: string }) =>
        definition.execute(args, options),
    });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------------------------

const STATE_SNAPSHOT_TOOL = "AGUISendStateSnapshot";
const STATE_DELTA_TOOL = "AGUISendStateDelta";

type StreamPart = { type: string; [key: string]: unknown };

type StreamObserver = {
  next: (event: BaseEvent) => void;
  complete: () => void;
  error: (error: unknown) => void;
};

function newId(): string {
  return crypto.randomUUID();
}

function formatToolError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * The built-in agent: one AG-UI `run` over the AI SDK's `streamText`.
 *
 * Server-side tools run in-process (with `execute`), client tools declared on the input are
 * offered to the model without an `execute` so the model can call them and the run ends for the
 * browser to answer, and `resume` entries append the tool results for interrupted calls.
 */
export class AgentLoopAgent extends AbstractAgent {
  declare pendingInterrupts: AgentInterrupt[];
  private readonly config: AgentLoopConfig;
  private abortController?: AbortController;

  constructor(config: AgentLoopConfig, identity: AgentLoopIdentity = {}) {
    super({
      agentId: identity.agentId ?? "",
      ...(identity.description !== undefined
        ? { description: identity.description }
        : {}),
    });
    this.config = config;
  }

  /**
   * Run through the AG-UI middleware chain (a `HeadlessToolsMiddleware`, the approval context,
   * learned-skill middleware). `AbstractAgent.runAgent` wraps the agent in a proxy that calls
   * `run(input, next)`, so a `run` declared with one parameter silently skips every middleware
   * registered with `.use()`. The loop's own `streamTurn` is the innermost link.
   */
  override run(
    input: RunAgentInput,
    next?: AbstractAgent,
  ): Observable<BaseEvent> {
    if (!next) return this.runOwnTurn(input);
    // `middlewares` is private on AbstractAgent; the proxy is the only way to run the chain the
    // same way `runAgent` does. A function-typed middleware receives (input, next); the chain is
    // built inside-out so the first-registered middleware sees the original input.
    const middlewares =
      (this as unknown as { middlewares: unknown[] }).middlewares ?? [];
    const innermost: AbstractAgent = Object.assign(Object.create(next), {
      run: (nextInput: RunAgentInput) => this.runOwnTurn(nextInput),
    });
    const chain = middlewares.reduceRight<AbstractAgent>(
      (inner, middleware) => {
        const runner =
          typeof middleware === "function"
            ? (middleware as (
                i: RunAgentInput,
                n: AbstractAgent,
              ) => Observable<BaseEvent>)
            : (
                middleware as {
                  run: (
                    i: RunAgentInput,
                    n: AbstractAgent,
                  ) => Observable<BaseEvent>;
                }
              ).run.bind(middleware);
        return Object.assign(Object.create(next), {
          run: (nextInput: RunAgentInput) => runner(nextInput, inner),
        });
      },
      innermost,
    );
    return chain.run(input);
  }

  override async getCapabilities(): Promise<Record<string, unknown>> {
    const inferred = {
      tools: { supported: true, clientProvided: true },
      transport: { streaming: true },
      humanInTheLoop: { interrupts: true },
    };
    const capabilities =
      "capabilities" in this.config ? this.config.capabilities : undefined;
    return capabilities ? { ...inferred, ...capabilities } : inferred;
  }

  private runOwnTurn(input: RunAgentInput): Observable<BaseEvent> {
    if (this.abortController) {
      throw new Error(
        "Agent is already running. Call abortRun() first or create a new instance.",
      );
    }
    const abortController = new AbortController();
    this.abortController = abortController;
    return new Observable<BaseEvent>((subscriber) => {
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
        protocolVersion: PROTOCOL_VERSION,
      } as BaseEvent);
      void this.execute(input, subscriber, abortController);
      return () => {
        abortController.abort();
        if (this.abortController === abortController)
          this.abortController = undefined;
      };
    });
  }

  private async execute(
    input: RunAgentInput,
    subscriber: StreamObserver,
    abortController: AbortController,
  ): Promise<void> {
    try {
      if ("type" in this.config && this.config.type === "custom") {
        for await (const event of this.config.factory({
          input,
          abortSignal: abortController.signal,
        })) {
          if (abortController.signal.aborted) break;
          subscriber.next(event);
        }
        if (!abortController.signal.aborted) {
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
        }
        subscriber.complete();
        return;
      }
      await this.streamModelTurn(input, subscriber, abortController);
    } catch (error) {
      if (abortController.signal.aborted) {
        subscriber.complete();
        return;
      }
      subscriber.next({
        type: EventType.RUN_ERROR,
        message: error instanceof Error ? error.message : String(error),
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      subscriber.error(error);
    } finally {
      if (this.abortController === abortController)
        this.abortController = undefined;
    }
  }

  private async streamModelTurn(
    input: RunAgentInput,
    subscriber: StreamObserver,
    abortController: AbortController,
  ): Promise<void> {
    const config = this.config as Extract<AgentLoopConfig, { model: unknown }>;
    const { streamText, stepCountIs, tool } = await resolveRuntimePeer<{
      streamText: (params: Record<string, unknown>) => {
        fullStream: AsyncIterable<StreamPart>;
      };
      stepCountIs: (count: number) => unknown;
      tool: (definition: Record<string, unknown>) => unknown;
    }>("ai");
    // G5: a routed turn asks the owner's route for its model first. A route whose cost ceiling is
    // already reached throws `ModelRouteRefusedError` here, before any model call, and the error
    // reaches the person through the run's RUN_ERROR event.
    let modelSpec: string | object = config.model;
    let routedModel: string | null = null;
    if (config.modelRouting) {
      const routing = config.modelRouting;
      const resolved = await routing.resolve({
        ownerUserId: routing.ownerUserId,
        runId: input.runId,
        threadId: input.threadId,
        taskClass: routing.taskClass,
      });
      if (resolved?.model) {
        modelSpec = resolved.model;
        routedModel = resolved.model;
      }
    }
    const model = await resolveModel(modelSpec, config.apiKey);
    // The `ai` package resolves `tool()` output against the LanguageModel it is handed; the model
    // passed to streamText below is the one resolved here, so nothing else is needed for tools.

    const systemMessages: { role: "system"; content: string }[] = [];
    const hasPrompt = !!config.prompt;
    const hasContext = input.context && input.context.length > 0;
    const hasState =
      input.state !== undefined &&
      input.state !== null &&
      !(
        typeof input.state === "object" && Object.keys(input.state).length === 0
      );
    if (hasPrompt || hasContext || hasState) {
      const parts: string[] = [];
      if (hasPrompt) parts.push(config.prompt as string);
      if (hasContext) {
        parts.push("\n## Context from the application\n");
        for (const ctx of input.context ?? []) {
          parts.push(`${ctx.description}:\n${ctx.value}\n`);
        }
      }
      if (hasState) {
        parts.push(
          `\n## Application State\nThis is state from the application that you can edit by calling AGUISendStateSnapshot or AGUISendStateDelta.\n\`\`\`json\n${JSON.stringify(input.state, null, 2)}\n\`\`\`\n`,
        );
      }
      systemMessages.push({ role: "system", content: parts.join("") });
    }

    const messages = convertMessages(input.messages, {
      forwardSystemMessages: config.forwardSystemMessages,
      forwardDeveloperMessages: config.forwardDeveloperMessages,
    });

    // Resume: append a tool result per resumed interrupt that has no answer yet.
    const resumeEntries = input.resume ?? [];
    if (resumeEntries.length > 0) {
      const toolNameById = new Map<string, string>();
      for (const message of input.messages) {
        if (message.role !== "assistant") continue;
        for (const call of message.toolCalls ?? []) {
          if (call.id && call.function?.name)
            toolNameById.set(call.id, call.function.name);
        }
      }
      const answered = new Set<string>();
      for (const message of messages as {
        role?: string;
        content?: unknown;
      }[]) {
        if (message.role !== "tool" || !Array.isArray(message.content))
          continue;
        for (const part of message.content as { toolCallId?: string }[]) {
          if (part?.toolCallId) answered.add(part.toolCallId);
        }
      }
      for (const entry of resumeEntries) {
        if (answered.has(entry.interruptId)) continue;
        const value =
          entry.status === "cancelled"
            ? { status: "cancelled" }
            : (entry.payload ?? { status: "resolved" });
        (messages as unknown[]).push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: entry.interruptId,
              toolName: toolNameById.get(entry.interruptId) ?? "",
              output: { type: "json", value },
            },
          ],
        });
      }
    }

    const inputTools = await clientToolsToAi(input.tools);
    const serverTools = await serverToolsToAi(config.tools);
    const allTools: AiToolSet = { ...inputTools, ...serverTools };

    // State-editing tools are always offered: the model edits application state through them.
    const stateTools: AiToolSet = {
      [STATE_SNAPSHOT_TOOL]: tool({
        description: "Replace the entire application state with a new snapshot",
        inputSchema: z.object({
          snapshot: z.any().describe("The complete new state object"),
        }),
        execute: async ({ snapshot }: { snapshot: unknown }) => ({
          success: true,
          snapshot,
        }),
      }),
      [STATE_DELTA_TOOL]: tool({
        description:
          "Apply incremental updates to application state using JSON Patch operations",
        inputSchema: z.object({
          delta: z.array(
            z.object({
              op: z.enum(["add", "replace", "remove"]),
              path: z.string(),
              value: z.any().optional(),
            }),
          ),
        }),
        execute: async ({ delta }: { delta: unknown }) => ({
          success: true,
          delta,
        }),
      }),
    };

    const streamParams: Record<string, unknown> = {
      model,
      messages,
      tools: { ...allTools, ...stateTools },
      toolChoice: config.toolChoice,
      stopWhen: config.maxSteps ? stepCountIs(config.maxSteps) : undefined,
      maxOutputTokens: config.maxOutputTokens,
      temperature: config.temperature,
      topP: config.topP,
      topK: config.topK,
      presencePenalty: config.presencePenalty,
      frequencyPenalty: config.frequencyPenalty,
      stopSequences: config.stopSequences,
      seed: config.seed,
      providerOptions: config.providerOptions,
      maxRetries: config.maxRetries,
      abortSignal: abortController.signal,
    };

    const response = streamText(
      messages.length > 0
        ? {
            ...streamParams,
            system: systemMessages.length > 0 ? systemMessages : undefined,
          }
        : { ...streamParams, messages: systemMessages },
    );

    const interruptToolNames = new Set(
      (config.tools ?? [])
        .filter((entry) => entry.interrupt)
        .map((entry) => entry.name),
    );
    const interruptToolMeta = new Map(
      (config.tools ?? [])
        .filter((entry) => entry.interrupt)
        .map((entry) => [
          entry.name,
          {
            reason: entry.interruptReason ?? "tool_call",
            message: entry.interruptMessage,
          },
        ]),
    );

    const pendingInterrupts: AgentInterrupt[] = [];
    const toolCallStates = new Map<
      string,
      {
        toolName?: string;
        started: boolean;
        hasArgsDelta: boolean;
        ended: boolean;
      }
    >();
    const ensureToolCallState = (toolCallId: string) => {
      let state = toolCallStates.get(toolCallId);
      if (!state) {
        state = { started: false, hasArgsDelta: false, ended: false };
        toolCallStates.set(toolCallId, state);
      }
      return state;
    };

    let messageId = newId();
    let reasoningMessageId = newId();
    let isInReasoning = false;
    const closeReasoningIfOpen = () => {
      if (!isInReasoning) return;
      isInReasoning = false;
      subscriber.next({
        type: EventType.REASONING_MESSAGE_END,
        messageId: reasoningMessageId,
      } as BaseEvent);
      subscriber.next({
        type: EventType.REASONING_END,
        messageId: reasoningMessageId,
      } as BaseEvent);
    };

    let terminalEventEmitted = false;
    // G5: the routed model is what usage is recorded against, whether or not the route changed it.
    const usageModel =
      routedModel ??
      (typeof modelSpec === "string" ? modelSpec : null) ??
      (() => {
        const info = model as { modelId?: unknown } | null;
        return info && typeof info.modelId === "string"
          ? info.modelId
          : "unknown";
      })();
    let inputTokens = 0;
    let outputTokens = 0;
    for await (const part of response.fullStream) {
      if (part.type !== "reasoning-delta") closeReasoningIfOpen();
      switch (part.type) {
        case "abort": {
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            ...(input.protocolVersion !== undefined
              ? { outcome: { type: "cancelled" } }
              : {}),
          } as BaseEvent);
          terminalEventEmitted = true;
          subscriber.complete();
          break;
        }
        case "reasoning-start": {
          reasoningMessageId =
            typeof part.id === "string" && part.id ? part.id : newId();
          subscriber.next({
            type: EventType.REASONING_START,
            messageId: reasoningMessageId,
          } as BaseEvent);
          subscriber.next({
            type: EventType.REASONING_MESSAGE_START,
            messageId: reasoningMessageId,
            role: "reasoning",
          } as BaseEvent);
          isInReasoning = true;
          break;
        }
        case "reasoning-delta": {
          const delta = typeof part.text === "string" ? part.text : "";
          if (!delta) break;
          subscriber.next({
            type: EventType.REASONING_MESSAGE_CONTENT,
            messageId: reasoningMessageId,
            delta,
          } as BaseEvent);
          break;
        }
        case "reasoning-end":
          break;
        case "tool-input-start": {
          const toolCallId = String(part.id);
          const state = ensureToolCallState(toolCallId);
          state.toolName = part.toolName as string;
          if (!state.started) {
            state.started = true;
            subscriber.next({
              type: EventType.TOOL_CALL_START,
              parentMessageId: messageId,
              toolCallId,
              toolCallName: part.toolName,
            } as BaseEvent);
          }
          break;
        }
        case "tool-input-delta": {
          const toolCallId = String(part.id);
          const state = ensureToolCallState(toolCallId);
          state.hasArgsDelta = true;
          subscriber.next({
            type: EventType.TOOL_CALL_ARGS,
            toolCallId,
            delta: part.delta,
          } as BaseEvent);
          break;
        }
        case "tool-input-end":
          break;
        case "text-start":
          messageId =
            typeof part.id === "string" && part.id ? part.id : newId();
          break;
        case "text-delta": {
          const textDelta = typeof part.text === "string" ? part.text : "";
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CHUNK,
            role: "assistant",
            messageId,
            delta: textDelta,
          } as BaseEvent);
          break;
        }
        case "tool-call": {
          const toolCallId = String(part.toolCallId);
          const state = ensureToolCallState(toolCallId);
          state.toolName = (part.toolName as string) ?? state.toolName;
          if (!state.started) {
            state.started = true;
            subscriber.next({
              type: EventType.TOOL_CALL_START,
              parentMessageId: messageId,
              toolCallId,
              toolCallName: part.toolName,
            } as BaseEvent);
          }
          if (!state.hasArgsDelta && part.input !== undefined) {
            let serialized = "";
            if (typeof part.input === "string") serialized = part.input;
            else {
              try {
                serialized = JSON.stringify(part.input);
              } catch {
                serialized = String(part.input);
              }
            }
            if (serialized.length > 0) {
              subscriber.next({
                type: EventType.TOOL_CALL_ARGS,
                toolCallId,
                delta: serialized,
              } as BaseEvent);
              state.hasArgsDelta = true;
            }
          }
          if (!state.ended) {
            state.ended = true;
            subscriber.next({
              type: EventType.TOOL_CALL_END,
              toolCallId,
            } as BaseEvent);
          }
          if (state.toolName && interruptToolNames.has(state.toolName)) {
            const meta = interruptToolMeta.get(state.toolName);
            pendingInterrupts.push({
              id: toolCallId,
              toolCallId,
              reason: meta?.reason ?? "tool_call",
              ...(meta?.message ? { message: meta.message } : {}),
            });
          }
          break;
        }
        case "tool-result": {
          const toolCallId = String(part.toolCallId);
          const toolName =
            (part.toolName as string | undefined) ??
            toolCallStates.get(toolCallId)?.toolName ??
            "";
          if (toolName && interruptToolNames.has(toolName)) {
            toolCallStates.delete(toolCallId);
            break;
          }
          const toolResult =
            "output" in part ? part.output : (part.result ?? null);
          toolCallStates.delete(toolCallId);
          if (
            toolName === STATE_SNAPSHOT_TOOL &&
            toolResult &&
            typeof toolResult === "object"
          ) {
            const snapshot = (toolResult as { snapshot?: unknown }).snapshot;
            if (snapshot !== undefined) {
              subscriber.next({
                type: EventType.STATE_SNAPSHOT,
                snapshot,
              } as BaseEvent);
            }
          } else if (
            toolName === STATE_DELTA_TOOL &&
            toolResult &&
            typeof toolResult === "object"
          ) {
            const delta = (toolResult as { delta?: unknown }).delta;
            if (delta !== undefined) {
              subscriber.next({
                type: EventType.STATE_DELTA,
                delta,
              } as BaseEvent);
            }
          }
          let serializedResult: string;
          try {
            serializedResult = JSON.stringify(toolResult);
          } catch {
            serializedResult = `[Unserializable tool result from ${toolName || toolCallId}]`;
          }
          subscriber.next({
            type: EventType.TOOL_CALL_RESULT,
            role: "tool",
            messageId: newId(),
            toolCallId,
            content: serializedResult,
          } as BaseEvent);
          break;
        }
        case "tool-error": {
          const toolCallId = String(part.toolCallId);
          const toolName =
            (part.toolName as string | undefined) ??
            toolCallStates.get(toolCallId)?.toolName ??
            "";
          if (toolName && interruptToolNames.has(toolName)) {
            toolCallStates.delete(toolCallId);
            break;
          }
          toolCallStates.delete(toolCallId);
          subscriber.next({
            type: EventType.TOOL_CALL_RESULT,
            role: "tool",
            messageId: newId(),
            toolCallId,
            content: `Error: ${formatToolError(part.error)}`,
          } as BaseEvent);
          break;
        }
        case "finish": {
          const finishUsage = part.totalUsage ?? part.usage;
          if (finishUsage && typeof finishUsage === "object") {
            const usage = finishUsage as {
              inputTokens?: unknown;
              outputTokens?: unknown;
            };
            if (typeof usage.inputTokens === "number")
              inputTokens = usage.inputTokens;
            if (typeof usage.outputTokens === "number")
              outputTokens = usage.outputTokens;
          }
          const modelInfo = model as {
            provider?: unknown;
            modelId?: unknown;
          } | null;
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            ...(modelInfo && typeof modelInfo === "object"
              ? {
                  ...(typeof modelInfo.provider === "string"
                    ? { provider: modelInfo.provider }
                    : {}),
                  ...(typeof modelInfo.modelId === "string"
                    ? { model: modelInfo.modelId }
                    : {}),
                }
              : {}),
            ...(pendingInterrupts.length > 0
              ? {
                  outcome: { type: "interrupt", interrupts: pendingInterrupts },
                }
              : {}),
          } as BaseEvent);
          terminalEventEmitted = true;
          subscriber.complete();
          break;
        }
        case "error": {
          if (abortController.signal.aborted) break;
          const err = part.error ?? part.message ?? part.cause;
          subscriber.next({
            type: EventType.RUN_ERROR,
            message:
              err instanceof Error
                ? err.message
                : typeof err === "string"
                  ? err
                  : `AI SDK stream error: ${JSON.stringify(part)}`,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          terminalEventEmitted = true;
          subscriber.error(err instanceof Error ? err : new Error(String(err)));
          break;
        }
        default:
          break;
      }
      if (terminalEventEmitted) break;
    }

    if (!terminalEventEmitted) {
      closeReasoningIfOpen();
      if (!abortController.signal.aborted) {
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
          ...(pendingInterrupts.length > 0
            ? { outcome: { type: "interrupt", interrupts: pendingInterrupts } }
            : {}),
        } as BaseEvent);
      }
      subscriber.complete();
    }
    if (config.modelRouting && (inputTokens > 0 || outputTokens > 0)) {
      await config.modelRouting
        .record({
          ownerUserId: config.modelRouting.ownerUserId,
          runId: input.runId,
          threadId: input.threadId,
          taskClass: config.modelRouting.taskClass,
          model: usageModel,
          inputTokens,
          outputTokens,
        })
        .catch(() => undefined);
    }
  }

  override clone(): AgentLoopAgent {
    const cloned = new AgentLoopAgent(this.config, {
      ...(this.agentId !== undefined ? { agentId: this.agentId } : {}),
      ...(this.description !== undefined
        ? { description: this.description }
        : {}),
    });
    cloned.threadId = this.threadId;
    cloned.setState({ ...this.state });
    cloned.setMessages(this.messages);
    cloned.pendingInterrupts = [...this.pendingInterrupts];
    return cloned;
  }

  override abortRun(): void {
    this.abortController?.abort();
  }

  /** Wait for a running stream to settle, as the retired agent's detachActiveRun did. */
  override async detachActiveRun(): Promise<void> {
    this.abortController?.abort();
    this.abortController = undefined;
  }
}
