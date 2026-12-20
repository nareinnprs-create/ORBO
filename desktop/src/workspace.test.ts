import { describe, expect, test } from "bun:test";
import {
  buildWorkspaceReport,
  reportWorkspace,
  startWorkspaceReporting,
} from "./workspace";

describe("workspace reporting (G16)", () => {
  test("builds a report with the active app when the platform returns one", async () => {
    const report = await buildWorkspaceReport({
      platform: "windows",
      readActive: async () => ({ app: "Code", title: "memory.ts — ORBO" }),
    });
    expect(report).toEqual({
      platform: "windows",
      observation: true,
      active: { app: "Code", title: "memory.ts — ORBO" },
    });
  });

  test("reports open apps only when the active window cannot be read", async () => {
    const report = await buildWorkspaceReport({
      platform: "linux",
      readActive: async () => null,
    });
    expect(report).toEqual({ platform: "linux", observation: true });
  });

  test("a failing reader never fails the report", async () => {
    const report = await buildWorkspaceReport({
      platform: "macos",
      readActive: async () => {
        throw new Error("no accessibility permission");
      },
    });
    expect(report.active).toBeUndefined();
    expect(report.platform).toBe("macos");
  });

  test("PUTs to /api/memory/workspace with the person's bearer token", async () => {
    const calls: {
      url: string;
      method?: string;
      auth: string | null;
      body: unknown;
    }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method,
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const ok = await reportWorkspace({
      baseUrl: "http://127.0.0.1:3000/",
      token: "person-token",
      fetchImpl,
      readActive: async () => ({ app: "Slack" }),
      platform: "windows",
    });
    expect(ok).toBe(true);
    expect(calls[0]).toMatchObject({
      url: "http://127.0.0.1:3000/api/memory/workspace",
      method: "PUT",
      auth: "Bearer person-token",
      body: {
        platform: "windows",
        active: { app: "Slack" },
        observation: true,
      },
    });
  });

  test("sends nothing without a token, and a refused report is not an error", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("{}", { status: 401 });
    }) as unknown as typeof fetch;
    expect(
      await reportWorkspace({ baseUrl: "http://x", token: null, fetchImpl }),
    ).toBe(false);
    expect(called).toBe(false);
    expect(
      await reportWorkspace({
        baseUrl: "http://x",
        token: "t",
        fetchImpl: (async () =>
          new Response("{}", { status: 401 })) as unknown as typeof fetch,
        platform: "other",
        readActive: async () => null,
      }),
    ).toBe(false);
  });

  test("the interval reporter sends immediately and stops cleanly", async () => {
    let sends = 0;
    const stop = startWorkspaceReporting(
      {
        baseUrl: "http://x",
        token: "t",
        platform: "other",
        readActive: async () => null,
        fetchImpl: (async () => {
          sends += 1;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      },
      10_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop();
    expect(sends).toBe(1);
  });
});
