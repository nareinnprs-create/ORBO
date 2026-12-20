import { describe, expect, test } from "bun:test";
import {
  authRequiredMcpFailure,
  DEFAULT_RETRY_POLICY,
  probeServer,
  retryableMcpFailure,
  retryPolicy,
} from "../src/plugins/mcp";
import {
  grantedToolGuidance,
  serverInstructionsFor,
} from "../src/plugins/tools";

/**
 * G24 MCP client resilience: the retry/timeout policy, the retryable/auth classification, the
 * degraded probe, and per-server custom instructions threaded into a Bot's guidance.
 */

describe("the retry policy", () => {
  test("defaults are one retry, 2 s backoff, 60 s timeout", () => {
    expect(retryPolicy(undefined)).toEqual(DEFAULT_RETRY_POLICY);
    expect(DEFAULT_RETRY_POLICY).toMatchObject({
      maxRetries: 1,
      retryDelayMs: 2_000,
      timeoutMs: 60_000,
    });
  });

  test("a stored policy is clamped to the shipped bounds", () => {
    expect(
      retryPolicy({ maxRetries: 99, retryDelayMs: -5, timeoutMs: 5 }),
    ).toEqual({ maxRetries: 3, retryDelayMs: 0, timeoutMs: 1_000 });
    expect(
      retryPolicy({ maxRetries: "2", retryDelayMs: "500", timeoutMs: 120_000 }),
    ).toEqual({ maxRetries: 2, retryDelayMs: 500, timeoutMs: 120_000 });
    // Malformed fields fall back to the defaults rather than NaN.
    expect(retryPolicy({ maxRetries: "x", timeoutMs: null })).toEqual(
      DEFAULT_RETRY_POLICY,
    );
  });

  test("transport failures retry; refusals and JSON-RPC errors do not", () => {
    expect(retryableMcpFailure(new Error("fetch failed"))).toBe(true);
    expect(
      retryableMcpFailure(new Error("Error POSTing to endpoint (HTTP 503)")),
    ).toBe(true);
    expect(retryableMcpFailure(new Error("session not found"))).toBe(true);
    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    expect(retryableMcpFailure(timeout)).toBe(true);
    // A 4xx means the server understood and refused; a retry gets the same answer.
    expect(
      retryableMcpFailure(new Error("Error POSTing to endpoint (HTTP 401)")),
    ).toBe(false);
    expect(
      retryableMcpFailure(new Error("Error POSTing to endpoint (HTTP 404)")),
    ).toBe(false);
    expect(retryableMcpFailure(new Error("JSON-RPC error -32602"))).toBe(false);
    const code = Object.assign(new Error("refused"), { code: 500 });
    expect(retryableMcpFailure(code)).toBe(true);
    expect(
      retryableMcpFailure(Object.assign(new Error("no"), { code: 400 })),
    ).toBe(false);
  });

  test("an auth refusal is an auth prompt, a 403 is not", () => {
    expect(
      authRequiredMcpFailure(new Error("Error POSTing to endpoint (HTTP 401)")),
    ).toBe(true);
    expect(
      authRequiredMcpFailure(Object.assign(new Error("x"), { code: 401 })),
    ).toBe(true);
    expect(authRequiredMcpFailure(new Error("invalid_token"))).toBe(true);
    expect(
      authRequiredMcpFailure(new Error("Error POSTing to endpoint (HTTP 403)")),
    ).toBe(false);
  });
});

describe("the degraded probe", () => {
  test("an unreachable server answers ok:false with a bounded error", async () => {
    // A URL nothing listens on: connection refused is the probe's failure path, not a throw.
    const result = await probeServer({
      url: "http://127.0.0.1:1/mcp",
      retry: { maxRetries: 0, retryDelayMs: 0, timeoutMs: 1_000 },
    });
    expect(result.ok).toBe(false);
    expect(result.tools).toBe(0);
    expect(typeof result.error).toBe("string");
    expect((result.error ?? "").length).toBeLessThanOrEqual(300);
  });
});

describe("per-server custom instructions", () => {
  test("the catalogue note and the deployment's custom instructions are appended", async () => {
    const guidance = grantedToolGuidance(
      [
        {
          name: "mcp__github__create_pull_request",
          ref: "github/create_pull_request",
          description: "Open a PR",
          parameters: {} as never,
          execute: async () => "",
        },
      ],
      [],
      { github: "Never merge without approval." },
    );
    expect(guidance).toContain(
      "Instructions for github: Never merge without approval.",
    );
  });

  test("instructions for a server the Bot does not hold are not told to it", () => {
    const guidance = grantedToolGuidance(
      [
        {
          name: "mcp__github__list_issues",
          ref: "github/list_issues",
          description: "List issues",
          parameters: {} as never,
          execute: async () => "",
        },
      ],
      [],
      { zoom: "Recordings are private." },
    );
    expect(guidance).not.toContain("Recordings are private.");
  });

  test("serverInstructionsFor merges catalogue note then custom instructions", async () => {
    const out = await serverInstructionsFor({
      listServers: async () =>
        [
          {
            id: "github",
            catalogueInstructions: "Catalogue note.",
            customInstructions: "Deployment note.",
          },
          {
            id: "zoom",
            catalogueInstructions: null,
            customInstructions: "",
          },
          {
            id: "gmail",
            catalogueInstructions: null,
            customInstructions: "Mailbox note.",
          },
        ] as never,
    });
    expect(out).toEqual({
      github: "Catalogue note.\nDeployment note.",
      gmail: "Mailbox note.",
    });
  });
});
