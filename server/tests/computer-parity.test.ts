/**
 * G9-G11 unit tests: parity state, CUA model config, remote browser session and visual edit intent,
 * local computer-use gate. No database or browser is touched.
 */
import { describe, expect, test } from "bun:test";
import {
  parseVisualEditIntent,
  regionCentre,
  remoteSessionOf,
} from "../../agent-orbo-computer/src/remote";
import {
  createLocalUseStore,
  LOCAL_USE_OFF,
  parseLocalAction,
  performLocalAction,
} from "../src/computer/local-use";
import {
  createComputerParityStore,
  DEFAULT_COMPUTER_PARITY,
  parseCuaModelConfig,
  primaryCuaModel,
} from "../src/computer/parity";

describe("G9/G11 computer parity state", () => {
  test("defaults: tunnel open, forever box off, local use off", () => {
    const store = createComputerParityStore();
    expect(store.get("bot-a")).toEqual(DEFAULT_COMPUTER_PARITY);
    expect(store.get("bot-a")).toEqual({
      tunnel: true,
      forever: false,
      localUse: false,
    });
  });

  test("set merges and is per Bot", () => {
    const store = createComputerParityStore();
    store.set("bot-a", { tunnel: false });
    store.set("bot-a", { forever: true });
    store.set("bot-b", { localUse: true });
    expect(store.get("bot-a")).toEqual({
      tunnel: false,
      forever: true,
      localUse: false,
    });
    expect(store.get("bot-b").tunnel).toBe(true);
    expect(store.all()["bot-a"].forever).toBe(true);
  });

  test("initial state seeds from the durable copy", () => {
    const store = createComputerParityStore({ "bot-x": { forever: true } });
    expect(store.get("bot-x").forever).toBe(true);
    expect(store.get("bot-x").tunnel).toBe(true);
  });
});

describe("G10 CUA model config", () => {
  test("parses a chain of provider/model candidates and a cost ceiling", () => {
    const parsed = parseCuaModelConfig({
      chain: ["anthropic/claude-computer-use", "openai/gpt-5"],
      costLimitMicros: 250_000,
    });
    expect(parsed).toEqual({
      chain: ["anthropic/claude-computer-use", "openai/gpt-5"],
      costLimitMicros: 250_000,
    });
    expect(primaryCuaModel(parsed!)).toBe("anthropic/claude-computer-use");
  });

  test("drops malformed candidates and refuses a negative cost", () => {
    expect(parseCuaModelConfig({ chain: ["bad", "a/b", 7] })).toEqual({
      chain: ["a/b"],
      costLimitMicros: null,
    });
    expect(parseCuaModelConfig({ chain: [], costLimitMicros: -1 })).toBeNull();
    expect(parseCuaModelConfig(null)).toBeNull();
  });

  test("no chain means no primary CUA model", () => {
    expect(primaryCuaModel({ chain: [], costLimitMicros: null })).toBeNull();
  });
});

describe("G10 remote browser session and visual editor", () => {
  test("a running computer is a live session on the screencast transport", () => {
    const session = remoteSessionOf({
      botId: "bot-a",
      running: true,
      startedAt: "2026-12-19T00:00:00.000Z",
      viewport: { width: 1280, height: 800 },
    });
    expect(session.live).toBe(true);
    expect(session.transport).toBe("screencast");
    expect(session.viewport).toEqual({ width: 1280, height: 800 });
  });

  test("a drawn region becomes the centre of a click", () => {
    expect(regionCentre({ x: 10, y: 20, width: 100, height: 40 })).toEqual({
      x: 60,
      y: 40,
    });
  });

  test("visual edit intents are validated", () => {
    expect(
      parseVisualEditIntent({
        kind: "click",
        region: { x: 0, y: 0, width: 10, height: 10 },
      }),
    ).not.toBeNull();
    expect(
      parseVisualEditIntent({
        kind: "type",
        region: { x: 0, y: 0, width: 10, height: 10 },
        text: "hello",
      }),
    ).not.toBeNull();
    expect(
      parseVisualEditIntent({
        kind: "type",
        region: { x: 0, y: 0, width: 10, height: 10 },
        text: "",
      }),
    ).toBeNull();
    expect(
      parseVisualEditIntent({
        kind: "click",
        region: { x: 0, y: 0, width: 0, height: 10 },
      }),
    ).toBeNull();
  });
});

describe("G11 local computer-use gate", () => {
  test("off by default", async () => {
    const store = createLocalUseStore({
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => [] }),
        }),
      }),
    } as never);
    expect(await store.get("user-1")).toEqual(LOCAL_USE_OFF);
  });

  test("a local action is refused until opted in, and when the sidecar is absent", async () => {
    const refused = await performLocalAction({
      enabled: false,
      sidecar: async () => ({ ok: true }),
      action: { kind: "click", x: 1, y: 2 },
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.status).toBe(403);

    const offline = await performLocalAction({
      enabled: true,
      sidecar: null,
      action: { kind: "click", x: 1, y: 2 },
    });
    expect(offline.ok).toBe(false);
    if (!offline.ok) expect(offline.status).toBe(503);
  });

  test("an enabled action reaches the sidecar", async () => {
    const seen: unknown[] = [];
    const ok = await performLocalAction({
      enabled: true,
      sidecar: async (action) => {
        seen.push(action);
        return { done: true };
      },
      action: { kind: "key", key: "Enter" },
    });
    expect(ok.ok).toBe(true);
    expect(seen).toEqual([{ kind: "key", key: "Enter" }]);
  });

  test("local actions are parsed per gesture", () => {
    expect(parseLocalAction({ kind: "click", x: 1, y: 2 })).toEqual({
      kind: "click",
      x: 1,
      y: 2,
    });
    expect(parseLocalAction({ kind: "click", x: "1", y: 2 })).toBeNull();
    expect(parseLocalAction({ kind: "type", text: "" })).toBeNull();
    expect(parseLocalAction({ kind: "scroll" })).toEqual({ kind: "scroll" });
    expect(parseLocalAction({ kind: "nope" })).toBeNull();
  });
});
