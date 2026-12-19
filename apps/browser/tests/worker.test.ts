import { describe, expect, test } from "bun:test";
import type { capturePage } from "../src/capture";
import { BrowserError } from "../src/security";
import { createWorker } from "../src/worker";

/** The HTTP surface of the read-only worker (WS-04; 09 §4 first slice: `POST /browse`). */

const SECRET = "s".repeat(24);

function worker(
  capture: typeof capturePage = async () => {
    throw new BrowserError(
      "blocked_address",
      "Private or special network addresses are blocked.",
      403,
    );
  },
) {
  return createWorker({ secret: SECRET, capture });
}

function browse(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://browser.local/browse", {
    method: "POST",
    headers: {
      authorization: `Bearer ${SECRET}`,
      "content-type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("worker", () => {
  test("refuses a secret shorter than 24 characters", () => {
    expect(() => createWorker({ secret: "short" })).toThrow(/24 characters/);
  });

  test("returns the text snapshot only when html: false is requested", async () => {
    const page = {
      url: "https://example.com/",
      title: "Example",
      text: "Visible text",
      html: "<p>Visible text</p>",
      contentType: "text/html",
      status: 200,
      bytes: 20,
      requests: 1,
      redirects: 0,
      truncated: false,
    };
    const handler = createWorker({
      secret: SECRET,
      capture: async () => page,
    });
    const full = await handler(browse({ url: "https://example.com/" }));
    expect((await full.json()).html).toBe("<p>Visible text</p>");
    const snapshot = await handler(
      browse({ url: "https://example.com/", html: false }),
    );
    const body = await snapshot.json();
    expect(body.text).toBe("Visible text");
    expect(body.html).toBeUndefined();
  });

  test("health is open and names the worker", async () => {
    const response = await worker()(new Request("http://browser.local/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      service: "orbo-browser",
      readOnly: true,
    });
  });

  test("every other route needs the bearer secret", async () => {
    const handler = worker();
    const missing = await handler(
      new Request("http://browser.local/browse", { method: "POST" }),
    );
    expect(missing.status).toBe(401);
    const wrong = await handler(
      browse({ url: "https://example.com" }, { authorization: "Bearer nope" }),
    );
    expect(wrong.status).toBe(401);
    expect((await wrong.json()).error.code).toBe("unauthorized");
  });

  test("rejects an invalid body and an oversized body", async () => {
    const handler = worker();
    expect((await handler(browse({ url: "" }))).status).toBe(400);
    expect((await handler(browse("not json"))).status).toBe(400);
    expect((await handler(browse({ url: "x".repeat(2049) }))).status).toBe(400);
    const big = await handler(
      browse({ url: "https://example.com", pad: "x".repeat(17_000) }),
    );
    expect(big.status).toBe(413);
    expect((await big.json()).error.code).toBe("body_too_large");
  });

  test("a refused URL answers with the structured error and its status", async () => {
    const response = await worker()(browse({ url: "http://169.254.169.254/" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: {
        code: "blocked_address",
        message: "Private or special network addresses are blocked.",
      },
    });
  });

  test("an unexpected capture failure is a structured 502", async () => {
    const response = await worker(async () => {
      throw new Error("socket closed");
    })(browse({ url: "https://example.com" }));
    expect(response.status).toBe(502);
    expect((await response.json()).error).toEqual({
      code: "browser_failed",
      message: "socket closed",
    });
  });

  test("a successful capture returns the page snapshot", async () => {
    const handler = worker(async (url) => ({
      url,
      title: "Example",
      text: "Hello",
      html: "<p>Hello</p>",
      contentType: "text/html",
      status: 200,
      bytes: 15,
      requests: 1,
      redirects: 0,
      truncated: false,
    }));
    const response = await handler(browse({ url: "https://example.com/" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      url: "https://example.com/",
      title: "Example",
    });
  });

  test("one capture at a time: a second caller is told the worker is busy", async () => {
    let release: (() => void) | undefined;
    const handler = worker(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              url: "https://example.com/",
              title: "",
              text: "ok",
              html: "",
              contentType: "text/html",
              status: 200,
              bytes: 2,
              requests: 1,
              redirects: 0,
              truncated: false,
            });
        }),
    );
    const first = handler(browse({ url: "https://example.com/" }));
    await Promise.resolve();
    const second = await handler(browse({ url: "https://example.com/" }));
    expect(second.status).toBe(429);
    release?.();
    expect((await first).status).toBe(200);
  });
});
