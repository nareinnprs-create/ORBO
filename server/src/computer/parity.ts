/**
 * G9-G11: computer parity controls shared by the gateway and the routes.
 *
 * Every one of these is per-Bot state pushed to the computer process, plus the server-side record
 * that survives a restart. Kept free of the database and of Playwright so the gateway and its tests
 * share one implementation:
 *
 * - Egress tunnel policy (G9): whether the computer's outbound tunnel is open. A closed tunnel is
 *   pushed as `deny_all` and refuses every connection.
 * - Forever box (G9): a persistent Chromium partition that is never evicted for being idle.
 * - Local computer use (G11): the separate opt-in gate that lets a Bot drive the user's desktop.
 */
export type ComputerParityState = {
  tunnel: boolean;
  forever: boolean;
  localUse: boolean;
};

export const DEFAULT_COMPUTER_PARITY: ComputerParityState = {
  tunnel: true,
  forever: false,
  localUse: false,
};

/** Per-Bot parity state, held in memory; the durable copy is the `computer_parity` table. */
export function createComputerParityStore(
  initial: Partial<Record<string, Partial<ComputerParityState>>> = {},
) {
  const state = new Map<string, ComputerParityState>();
  for (const [botId, value] of Object.entries(initial)) {
    state.set(botId, { ...DEFAULT_COMPUTER_PARITY, ...value });
  }
  const get = (botId: string): ComputerParityState =>
    state.get(botId) ?? { ...DEFAULT_COMPUTER_PARITY };
  return {
    get,
    all(): Record<string, ComputerParityState> {
      return Object.fromEntries(state);
    },
    set(
      botId: string,
      patch: Partial<ComputerParityState>,
    ): ComputerParityState {
      const next = { ...get(botId), ...patch };
      state.set(botId, next);
      return next;
    },
  };
}

export type ComputerParityStore = ReturnType<typeof createComputerParityStore>;

/**
 * G10: the CUA (computer-use agent) model class.
 *
 * A CUA model drives a browser by screenshots and coordinates rather than by DOM tools, so it is
 * routed separately from the default chat model. The class is the existing `cua` task class in
 * `model_routes`; this resolves the configured candidate for it, falling back to the deployment
 * default when no CUA route is set.
 */
export type CuaModelConfig = {
  /** Ordered `provider/model` candidates; the first healthy one is used. */
  chain: string[];
  /** Per-run ceiling in micro-dollars. Null means no ceiling. */
  costLimitMicros: number | null;
};

export const DEFAULT_CUA_MODEL_CONFIG: CuaModelConfig = {
  chain: [],
  costLimitMicros: null,
};

export function parseCuaModelConfig(value: unknown): CuaModelConfig | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const chain = Array.isArray(record.chain)
    ? record.chain.filter(
        (entry): entry is string =>
          typeof entry === "string" && /^[^/\s]+\/\S+$/.test(entry),
      )
    : [];
  if (record.chain !== undefined && !Array.isArray(record.chain)) return null;
  const cost = record.costLimitMicros;
  if (
    cost !== undefined &&
    cost !== null &&
    (typeof cost !== "number" || !Number.isInteger(cost) || cost < 0)
  )
    return null;
  return {
    chain,
    costLimitMicros: typeof cost === "number" ? cost : null,
  };
}

/** The first candidate to try, or null when none is configured. */
export function primaryCuaModel(config: CuaModelConfig): string | null {
  return config.chain[0] ?? null;
}
