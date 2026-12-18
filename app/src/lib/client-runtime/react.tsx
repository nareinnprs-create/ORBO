/**
 * Wave 3 module 7 — client-runtime (React).
 *
 * The React half of the in-repo client runtime: the provider that owns a `CopilotKitCore`, the
 * hooks that register frontend tools, human-in-the-loop tools, tool-call renderers and activity
 * renderers, `useAgent`, and the chat-configuration context. Same names and shapes as the
 * retired package's `/v2` entry point so the app's components import from here unchanged.
 */
import {
  type ComponentType,
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type A2UIClientEventMessage,
  A2UIProvider,
  A2UIRenderer,
  type ServerToClientMessage,
  useA2UIActions,
} from "./a2ui";
import {
  type ActivityRenderer,
  type AgentMessage,
  type AgentSubscriber,
  CopilotKitCore,
  type CopilotKitCoreConfig,
  type CopilotKitCoreErrorCode,
  DEFAULT_AGENT_ID,
  type FrontendTool,
  type InferSchemaOutput,
  type ProxiedAgent,
  ProxiedAgent as ProxiedAgentClass,
  partialJsonParse,
  type ReactToolCallRenderer,
  type StandardSchemaLike,
  type ToolCall,
  type ToolCallStatusValue,
} from "./core";

// ---------------------------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------------------------

export type CopilotKitContextValue = {
  copilotkit: CopilotKitCore;
  executingToolCallIds: ReadonlySet<string>;
};

const EMPTY_SET: ReadonlySet<string> = new Set();

export const CopilotKitContext = createContext<CopilotKitContextValue | null>(
  null,
);

export function useCopilotKit(): CopilotKitContextValue {
  const context = useContext(CopilotKitContext);
  if (!context) {
    throw new Error("useCopilotKit must be used inside <CopilotKitProvider>.");
  }
  return context;
}

export const CopilotKitAgentIdContext = createContext<string | undefined>(
  undefined,
);
export function useDefaultAgentId(): string | undefined {
  return useContext(CopilotKitAgentIdContext);
}

// ---------------------------------------------------------------------------------------------
// Chat configuration context
// ---------------------------------------------------------------------------------------------

export type CopilotChatConfigurationValue = {
  agentId: string;
  threadId: string;
  hasExplicitThreadId: boolean;
  isModalOpen: boolean;
  setModalOpen: (open: boolean) => void;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  drawerRegistered: boolean;
  registerDrawer: () => () => void;
  setActiveThreadId: (
    threadId: string,
    options?: { explicit?: boolean },
  ) => void;
  startNewThread: () => void;
};

const CopilotChatConfiguration =
  createContext<CopilotChatConfigurationValue | null>(null);

export const useCopilotChatConfiguration =
  (): CopilotChatConfigurationValue | null =>
    useContext(CopilotChatConfiguration);

export function CopilotChatConfigurationProvider({
  children,
  agentId,
  threadId,
  hasExplicitThreadId,
}: {
  children: ReactNode;
  labels?: Partial<Record<string, string>>;
  agentId?: string;
  threadId?: string;
  hasExplicitThreadId?: boolean;
  isModalDefaultOpen?: boolean;
}) {
  const parent = useContext(CopilotChatConfiguration);
  const providerAgentId = useDefaultAgentId();
  const resolvedAgentId =
    agentId ?? parent?.agentId ?? providerAgentId ?? DEFAULT_AGENT_ID;
  const threadControlled =
    threadId !== undefined && hasExplicitThreadId !== false;
  const [override, setOverride] = useState<{
    threadId: string;
    explicit: boolean;
  } | null>(null);
  const [modalOpen, setModalOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerCount, setDrawerCount] = useState(0);
  const resolvedThreadId = useMemo(() => {
    if (threadControlled) return threadId as string;
    if (override) return override.threadId;
    if (parent?.threadId) return parent.threadId;
    if (threadId) return threadId;
    return crypto.randomUUID();
  }, [threadControlled, threadId, override, parent?.threadId]);
  const value = useMemo<CopilotChatConfigurationValue>(
    () => ({
      agentId: resolvedAgentId,
      threadId: resolvedThreadId,
      hasExplicitThreadId: threadControlled
        ? true
        : (override?.explicit ?? hasExplicitThreadId ?? false),
      isModalOpen: modalOpen,
      setModalOpen,
      drawerOpen,
      setDrawerOpen,
      drawerRegistered: drawerCount > 0,
      registerDrawer: () => {
        setDrawerCount((count) => count + 1);
        return () => setDrawerCount((count) => Math.max(0, count - 1));
      },
      setActiveThreadId: (id, options) => {
        if (threadControlled) return;
        setOverride({ threadId: id, explicit: options?.explicit ?? true });
      },
      startNewThread: () => {
        if (threadControlled) return;
        setOverride({ threadId: crypto.randomUUID(), explicit: false });
      },
    }),
    [
      resolvedAgentId,
      resolvedThreadId,
      threadControlled,
      override,
      hasExplicitThreadId,
      modalOpen,
      drawerOpen,
      drawerCount,
    ],
  );
  return (
    <CopilotChatConfiguration.Provider value={value}>
      {children}
    </CopilotChatConfiguration.Provider>
  );
}

// ---------------------------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------------------------

export type CopilotKitProviderProps = {
  children: ReactNode;
  runtimeUrl?: string;
  headers?: Record<string, string> | (() => Record<string, string>);
  credentials?: RequestCredentials;
  properties?: Record<string, unknown>;
  agentId?: string;
  agents__unsafe_dev_only?: Record<string, ProxiedAgent>;
  renderToolCalls?: ReactToolCallRenderer[];
  renderActivityMessages?: ActivityRenderer[];
  frontendTools?: FrontendTool[];
  onError?: (event: {
    error: Error;
    code: CopilotKitCoreErrorCode;
    context: Record<string, unknown>;
  }) => void;
  defaultThrottleMs?: number;
  a2ui?: { catalog?: unknown };
  openGenerativeUI?: { designSkill?: string };
};

/**
 * Owns the client runtime for the authenticated app. Connects to `GET /info` on mount so the
 * runtime's agents are discoverable, and re-connects when `runtimeUrl` changes.
 */
export function CopilotKitProvider({
  children,
  runtimeUrl,
  headers,
  credentials,
  properties,
  agentId,
  agents__unsafe_dev_only,
  renderToolCalls,
  renderActivityMessages,
  frontendTools,
  onError,
  defaultThrottleMs,
  a2ui,
}: CopilotKitProviderProps) {
  const configRef = useRef<CopilotKitCoreConfig>({
    ...(runtimeUrl !== undefined ? { runtimeUrl } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(credentials !== undefined ? { credentials } : {}),
    ...(properties !== undefined ? { properties } : {}),
    ...(agents__unsafe_dev_only ? { agents__unsafe_dev_only } : {}),
    ...(renderToolCalls ? { renderToolCalls } : {}),
    ...(renderActivityMessages ? { renderActivityMessages } : {}),
    ...(frontendTools ? { tools: frontendTools } : {}),
    ...(onError ? { onError } : {}),
    ...(defaultThrottleMs !== undefined ? { defaultThrottleMs } : {}),
  });
  const [core] = useState(() => new CopilotKitCore(configRef.current));
  const headersKey = JSON.stringify(
    typeof headers === "function" ? headers() : (headers ?? {}),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: headersKey re-runs the effect when the header content changes.
  useEffect(() => {
    core.setHeaders(
      typeof headers === "function" ? headers() : (headers ?? {}),
    );
  }, [core, headersKey, headers]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-connect when the runtime URL changes.
  useEffect(() => {
    void core.connectRuntime();
  }, [core, runtimeUrl]);
  // A2UI: when the capability is on, an `a2ui-surface` activity renders its operations and an
  // action runs the conversation's agent with `forwardedProps.a2uiAction`.
  const a2uiEnabled = a2ui !== undefined;
  const a2uiRenderer = useMemo<ActivityRenderer | undefined>(() => {
    if (!a2uiEnabled) return undefined;
    return {
      activityType: "a2ui-surface",
      content: undefined,
      render: ({ content, agent }) => (
        <A2UISurface
          agent={agent}
          content={content as { a2ui_operations?: unknown[] } | undefined}
          onAction={(action) => {
            core.setProperties({
              ...core.properties,
              a2uiAction: { userAction: action.userAction },
            });
            const run = agent
              ? core.runAgent({
                  agent,
                  forwardedProps: {
                    a2uiAction: { userAction: action.userAction },
                  },
                })
              : Promise.resolve();
            void run.finally(() => {
              const { a2uiAction: _dropped, ...rest } = core.properties;
              core.setProperties(rest);
            });
          }}
        />
      ),
    };
  }, [core, a2uiEnabled]);
  useEffect(() => {
    if (!a2uiRenderer) return;
    core.addHookRenderActivityMessage(a2uiRenderer);
    return () => core.removeHookRenderActivityMessage("a2ui-surface");
  }, [core, a2uiRenderer]);
  const [executing, setExecuting] = useState<ReadonlySet<string>>(EMPTY_SET);
  useEffect(() => {
    return core.subscribe({
      onToolExecutionStart: ({ toolCallId }) => {
        setExecuting((current) => new Set(current).add(toolCallId));
      },
      onToolExecutionEnd: ({ toolCallId }) => {
        setExecuting((current) => {
          const next = new Set(current);
          next.delete(toolCallId);
          return next;
        });
      },
    }).unsubscribe;
  }, [core]);
  const value = useMemo<CopilotKitContextValue>(
    () => ({ copilotkit: core, executingToolCallIds: executing }),
    [core, executing],
  );
  return (
    <CopilotKitAgentIdContext.Provider value={agentId}>
      <CopilotKitContext.Provider value={value}>
        {children}
      </CopilotKitContext.Provider>
    </CopilotKitAgentIdContext.Provider>
  );
}

/**
 * The A2UI surface: replays a message's `a2ui_operations` into a provider and renders the surface
 * by id. Kept inside the provider so the activity renderer can close over the core.
 */
function A2UISurface({
  content,
  onAction,
}: {
  agent: ProxiedAgent | undefined;
  content: { a2ui_operations?: unknown[] } | undefined;
  onAction: (action: A2UIClientEventMessage) => void;
}) {
  const operations = (content?.a2ui_operations ??
    []) as ServerToClientMessage[];
  // The operations array is rebuilt on every render of the activity message; key the replay on
  // its content so the provider's state update settles instead of re-triggering itself.
  const operationsKey = JSON.stringify(operations);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on content, see above.
  const surfaceId = useMemo(() => {
    for (const operation of operations) {
      if (operation.createSurface?.surfaceId)
        return operation.createSurface.surfaceId;
      if (operation.updateComponents?.surfaceId)
        return operation.updateComponents.surfaceId;
    }
    return "default";
  }, [operationsKey]);
  return (
    <A2UIProvider onAction={onAction}>
      <A2UISurfaceMessages
        operations={operations}
        operationsKey={operationsKey}
      />
      <A2UIRenderer surfaceId={surfaceId} />
    </A2UIProvider>
  );
}

function A2UISurfaceMessages({
  operations,
  operationsKey,
}: {
  operations: ServerToClientMessage[];
  operationsKey: string;
}) {
  const { processMessages } = useA2UIActions();
  // biome-ignore lint/correctness/useExhaustiveDependencies: replay once per content change.
  useEffect(() => {
    processMessages(operations);
  }, [processMessages, operationsKey]);
  return null;
}

// ---------------------------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------------------------

export enum UseAgentUpdate {
  OnMessagesChanged = "OnMessagesChanged",
  OnStateChanged = "OnStateChanged",
  OnRunStatusChanged = "OnRunStatusChanged",
}

const ALL_UPDATES = [
  UseAgentUpdate.OnMessagesChanged,
  UseAgentUpdate.OnStateChanged,
  UseAgentUpdate.OnRunStatusChanged,
];

export function useAgent(
  options: {
    agentId?: string;
    threadId?: string;
    runtimeAgentId?: string;
    updates?: UseAgentUpdate[];
    throttleMs?: number;
  } = {},
): { agent: ProxiedAgent; isReady: boolean } {
  const { agentId, threadId, runtimeAgentId, updates } = options;
  const chatConfig = useCopilotChatConfiguration();
  const providerAgentId = useDefaultAgentId();
  const resolvedAgentId =
    agentId ?? chatConfig?.agentId ?? providerAgentId ?? DEFAULT_AGENT_ID;
  const { copilotkit } = useCopilotKit();
  const [, forceUpdate] = useReducer((x: number) => x + 1, 0);
  const provisionalCache = useRef(new Map<string, ProxiedAgent>());
  const [proxyAgent, setProxyAgent] = useState<ProxiedAgent | null>(null);

  useEffect(() => {
    if (runtimeAgentId === undefined) {
      setProxyAgent(null);
      return;
    }
    const registration = copilotkit.registerProxiedAgent({
      agentId: resolvedAgentId,
      runtimeAgentId,
    });
    provisionalCache.current.delete(resolvedAgentId);
    setProxyAgent(registration.agent);
    return () => {
      registration.unregister();
      setProxyAgent(null);
    };
  }, [copilotkit, resolvedAgentId, runtimeAgentId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-resolve when the runtime's agents or URL change.
  const { agent, isReady } = useMemo(() => {
    if (runtimeAgentId !== undefined) {
      if (proxyAgent) {
        provisionalCache.current.delete(resolvedAgentId);
        return { agent: proxyAgent, isReady: true };
      }
      const cached = provisionalCache.current.get(resolvedAgentId);
      if (cached) return { agent: cached, isReady: false };
      const provisional = new ProxiedAgentClass({
        runtimeUrl: copilotkit.runtimeUrl ?? "",
        agentId: resolvedAgentId,
        runtimeAgentId,
        headers: { ...copilotkit.headers },
      });
      provisionalCache.current.set(resolvedAgentId, provisional);
      return { agent: provisional, isReady: false };
    }
    const existing = copilotkit.getAgent(resolvedAgentId);
    if (existing) {
      provisionalCache.current.delete(resolvedAgentId);
      return { agent: existing, isReady: true };
    }
    const cached = provisionalCache.current.get(resolvedAgentId);
    if (cached) return { agent: cached, isReady: false };
    const provisional = new ProxiedAgentClass({
      runtimeUrl: copilotkit.runtimeUrl ?? "",
      agentId: resolvedAgentId,
      headers: { ...copilotkit.headers },
    });
    provisionalCache.current.set(resolvedAgentId, provisional);
    return { agent: provisional, isReady: false };
  }, [
    resolvedAgentId,
    runtimeAgentId,
    proxyAgent,
    copilotkit,
    copilotkit.agents,
    copilotkit.runtimeUrl,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: forceUpdate is a stable dispatcher.
  useEffect(() => {
    if (updates && updates.length === 0) return;
    const flags = updates ?? ALL_UPDATES;
    let active = true;
    let scheduled = false;
    const refresh = () => {
      if (!active || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (active) forceUpdate();
      });
    };
    const handlers: AgentSubscriber = {};
    if (flags.includes(UseAgentUpdate.OnMessagesChanged))
      handlers.onMessagesChanged = refresh;
    if (flags.includes(UseAgentUpdate.OnStateChanged))
      handlers.onStateChanged = refresh;
    if (flags.includes(UseAgentUpdate.OnRunStatusChanged)) {
      handlers.onRunInitialized = refresh;
      handlers.onRunStartedEvent = refresh;
      handlers.onRunFinishedEvent = refresh;
      handlers.onRunFailed = refresh;
      handlers.onRunErrorEvent = refresh;
    }
    const subscription = agent.subscribe(handlers);
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [agent, updates, forceUpdate]);

  const configThreadId = chatConfig?.threadId;
  const configExplicit = chatConfig?.hasExplicitThreadId;
  const resolvedThreadId =
    threadId ?? (configExplicit ? configThreadId : undefined);
  useEffect(() => {
    if (!resolvedThreadId) return;
    agent.threadId = resolvedThreadId;
  }, [agent, resolvedThreadId]);

  return { agent, isReady };
}

export type RenderToolInProgressProps<S> = {
  name: string;
  toolCallId: string;
  parameters: Partial<InferSchemaOutput<S>>;
  status: "inProgress";
  result: undefined;
};
export type RenderToolExecutingProps<S> = {
  name: string;
  toolCallId: string;
  parameters: InferSchemaOutput<S>;
  status: "executing";
  result: undefined;
};
export type RenderToolCompleteProps<S> = {
  name: string;
  toolCallId: string;
  parameters: InferSchemaOutput<S>;
  status: "complete";
  result: string;
};
export type RenderToolProps<S> =
  | RenderToolInProgressProps<S>
  | RenderToolExecutingProps<S>
  | RenderToolCompleteProps<S>;

export type InferRenderProps<T> =
  T extends StandardSchemaLike<infer O> ? O : Record<string, unknown>;

/** The render props for a frontend tool: the parsed args, the status and the result text. */
export type ReactFrontendToolRenderProps<TArgs = Record<string, unknown>> = {
  name: string;
  toolCallId: string;
  args: TArgs;
  result: string | undefined;
  status: ToolCallStatusValue;
};

export type ReactFrontendTool<
  T extends Record<string, unknown> = Record<string, unknown>,
> = FrontendTool<T> & {
  render?: ReactToolCallRenderer<T>["render"];
};

/** Register a frontend tool (and its renderer). */
export function useFrontendTool<
  T extends Record<string, unknown> = Record<string, unknown>,
>(tool: ReactFrontendTool<T>, deps: ReadonlyArray<unknown> = []): void {
  const { copilotkit } = useCopilotKit();
  const depsKey = JSON.stringify(deps);
  // The handler is deliberately not a dependency: the retired SDK kept the first handler, and the
  // approval wrapper's comment relies on that behaviour.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional, see above.
  useLayoutEffect(() => {
    if (copilotkit.getTool({ toolName: tool.name, agentId: tool.agentId })) {
      copilotkit.removeTool(tool.name, tool.agentId);
    }
    copilotkit.addTool(
      tool as unknown as FrontendTool<Record<string, unknown>>,
    );
    if (tool.render) {
      copilotkit.addHookRenderToolCall({
        name: tool.name,
        args: tool.parameters,
        ...(tool.agentId !== undefined ? { agentId: tool.agentId } : {}),
        render: tool.render as unknown as ReactToolCallRenderer["render"],
      });
    }
    return () => {
      copilotkit.removeTool(tool.name, tool.agentId);
    };
  }, [tool.name, tool.available, copilotkit, depsKey]);
}

export function useFrontendTools(
  tools: ReadonlyArray<ReactFrontendTool<Record<string, unknown>>> | undefined,
  deps: ReadonlyArray<unknown> = [],
): void {
  const { copilotkit } = useCopilotKit();
  const depsKey = JSON.stringify(deps);
  const toolKey = JSON.stringify(
    (tools ?? []).map((tool) => [
      tool.name,
      tool.description ?? null,
      tool.agentId ?? null,
      tool.available ?? null,
    ]),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-register on content/deps change.
  useLayoutEffect(() => {
    const registered = tools ?? [];
    for (const tool of registered) {
      copilotkit.addTool(
        tool as unknown as FrontendTool<Record<string, unknown>>,
      );
      if (tool.render) {
        copilotkit.addHookRenderToolCall({
          name: tool.name,
          args: tool.parameters,
          ...(tool.agentId !== undefined ? { agentId: tool.agentId } : {}),
          render: tool.render as unknown as ReactToolCallRenderer["render"],
        });
      }
    }
    return () => {
      for (const tool of registered)
        copilotkit.removeTool(tool.name, tool.agentId);
    };
  }, [toolKey, copilotkit, depsKey]);
}

export type ReactHumanInTheLoop<
  T extends Record<string, unknown> = Record<string, unknown>,
> = Omit<FrontendTool<T>, "handler"> & {
  parameters?: unknown;
  render: (props: {
    name: string;
    description: string;
    toolCallId: string;
    agentId?: string;
    args: T;
    status: ToolCallStatusValue;
    result: string | undefined;
    respond: ((result: unknown) => Promise<void>) | undefined;
  }) => ReactNode;
};

/**
 * Register a human-in-the-loop tool: the handler waits for the rendered card's `respond(result)`,
 * and the run resumes when it is called. The render component gets the card props plus `respond`.
 */
export function useHumanInTheLoop<
  T extends Record<string, unknown> = Record<string, unknown>,
>(tool: ReactHumanInTheLoop<T>, deps: ReadonlyArray<unknown> = []): void {
  const { copilotkit } = useCopilotKit();
  const resolveRef = useRef<((result: unknown) => void) | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const respond = useCallback(async (result: unknown) => {
    if (resolveRef.current) {
      cleanupRef.current?.();
      cleanupRef.current = null;
      resolveRef.current(result);
      resolveRef.current = null;
    }
  }, []);
  const handler = useCallback(
    async (
      _args: Record<string, unknown>,
      context: { signal?: AbortSignal },
    ) => {
      const signal = context?.signal;
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Human-in-the-loop interaction aborted"));
          return;
        }
        resolveRef.current = resolve;
        if (signal) {
          const onAbort = () => {
            cleanupRef.current = null;
            resolveRef.current = null;
            reject(new Error("Human-in-the-loop interaction aborted"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          cleanupRef.current = () =>
            signal.removeEventListener("abort", onAbort);
        }
      });
    },
    [],
  );
  const RenderComponent = useCallback(
    (props: Record<string, unknown>) => {
      const ToolComponent = tool.render as ComponentType<
        Record<string, unknown>
      >;
      const status = props.status as ToolCallStatusValue | undefined;
      const enhanced = {
        ...props,
        name: tool.name,
        description: tool.description ?? "",
        agentId: tool.agentId,
        respond: status === "executing" ? respond : undefined,
      };
      return <ToolComponent {...enhanced} />;
    },
    [tool.render, tool.name, tool.description, tool.agentId, respond],
  );
  useFrontendTool(
    {
      ...tool,
      type: "human-in-the-loop",
      handler,
      render: RenderComponent as ReactFrontendTool<T>["render"],
    } as ReactFrontendTool<T>,
    deps,
  );
  useLayoutEffect(() => {
    return () => {
      copilotkit.removeHookRenderToolCall(tool.name, tool.agentId);
    };
  }, [copilotkit, tool.name, tool.agentId]);
}

/** Register a tool-call renderer (`render({ name, toolCallId, parameters, status, result })`). */
export function useRenderTool<
  S extends StandardSchemaLike = StandardSchemaLike,
>(
  config: {
    name: string;
    parameters?: S;
    agentId?: string;
    render: (props: RenderToolProps<S>) => ReactElement | null;
  },
  deps: ReadonlyArray<unknown> = [],
): void {
  const { copilotkit } = useCopilotKit();
  const depsKey = JSON.stringify(deps);
  // biome-ignore lint/correctness/useExhaustiveDependencies: renderer identity is by name/deps.
  useEffect(() => {
    const renderer: ReactToolCallRenderer = {
      name: config.name,
      args: config.parameters,
      ...(config.agentId !== undefined ? { agentId: config.agentId } : {}),
      render: (props) =>
        config.render({
          name: props.name,
          toolCallId: props.toolCallId,
          parameters: props.args as never,
          status: props.status as never,
          result: props.result as never,
        } as never) as never,
    };
    copilotkit.addHookRenderToolCall(renderer);
  }, [config.name, config.agentId, copilotkit, depsKey]);
}
export function defineToolCallRenderer(
  def: ReactToolCallRenderer,
): ReactToolCallRenderer {
  return def;
}

export type UseRenderToolCallProps = {
  toolCall: ToolCall;
  toolMessage?: {
    id: string;
    role: "tool";
    toolCallId: string;
    content: unknown;
  };
};

/** Returns a function that renders one tool call from the registered renderers. */
export function useRenderToolCall(): (
  props: UseRenderToolCallProps,
) => ReactElement | null {
  const { copilotkit, executingToolCallIds } = useCopilotKit();
  const agentId = useCopilotChatConfiguration()?.agentId ?? DEFAULT_AGENT_ID;
  const renderers = useSyncExternalStore(
    (callback) =>
      copilotkit.subscribe({ onRenderToolCallsChanged: callback }).unsubscribe,
    () => copilotkit.getRenderToolCalls(),
    () => copilotkit.getRenderToolCalls(),
  );
  return useCallback(
    ({ toolCall, toolMessage }: UseRenderToolCallProps) => {
      const exact = renderers.filter(
        (renderer) => renderer.name === toolCall.function.name,
      );
      const config =
        exact.find((renderer) => renderer.agentId === agentId) ??
        exact.find((renderer) => !renderer.agentId) ??
        exact[0] ??
        renderers.find((renderer) => renderer.name === "*");
      if (!config) return null;
      const args = partialJsonParse(toolCall.function.arguments);
      const RenderComponent = config.render;
      const status: ToolCallStatusValue = toolMessage
        ? "complete"
        : executingToolCallIds.has(toolCall.id)
          ? "executing"
          : "inProgress";
      const result = toolMessage ? contentText(toolMessage.content) : undefined;
      return (
        <RenderComponent
          key={toolCall.id}
          name={toolCall.function.name}
          toolCallId={toolCall.id}
          args={args}
          status={status}
          result={result}
        />
      ) as never;
    },
    [renderers, executingToolCallIds, agentId],
  );
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part &&
      typeof part === "object" &&
      "text" in part &&
      typeof part.text === "string"
        ? part.text
        : "",
    )
    .join("");
}

/** Render an activity message from the registered activity renderers. */
export function useRenderActivityMessage(): {
  renderActivityMessage: (message: AgentMessage) => ReactElement | null;
  findRenderer: (activityType: string) => ActivityRenderer | null;
} {
  const { copilotkit } = useCopilotKit();
  const agentId = useCopilotChatConfiguration()?.agentId ?? DEFAULT_AGENT_ID;
  const renderers = copilotkit.getRenderActivityMessages();
  const findRenderer = useCallback(
    (activityType: string) => {
      if (renderers.length === 0) return null;
      const matches = renderers.filter(
        (renderer) => renderer.activityType === activityType,
      );
      return (
        matches.find((renderer) => renderer.agentId === agentId) ??
        matches.find((renderer) => renderer.agentId === undefined) ??
        renderers.find((renderer) => renderer.activityType === "*") ??
        null
      );
    },
    [agentId, renderers],
  );
  const renderActivityMessage = useCallback(
    (message: AgentMessage) => {
      const activityType =
        (message as { activityType?: string }).activityType ?? "";
      const renderer = findRenderer(activityType);
      if (!renderer) return null;
      let content: unknown = message.content;
      const validator = renderer.content?.["~standard"]?.validate;
      if (validator) {
        const parsed = validator(message.content) as {
          value?: unknown;
          issues?: unknown;
        };
        if (
          parsed &&
          typeof parsed === "object" &&
          "issues" in parsed &&
          parsed.issues
        ) {
          return null;
        }
        if (parsed && typeof parsed === "object" && "value" in parsed)
          content = parsed.value;
      }
      const Component = renderer.render;
      const agent = copilotkit.getAgent(agentId);
      return (
        <Component
          key={message.id}
          activityType={activityType}
          content={content}
          message={message}
          agent={agent}
        />
      ) as never;
    },
    [agentId, copilotkit, findRenderer],
  );
  return useMemo(
    () => ({ renderActivityMessage, findRenderer }),
    [renderActivityMessage, findRenderer],
  );
}

export { EMPTY_SET };
