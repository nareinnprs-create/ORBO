import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { capturePage } from "../src/capture";
import { createBudgetState, guardedGet } from "../src/transport";

/**
 * Redirect re-checks and budgets (WS-04; ported from the upstream `transport.test.ts`).
 *
 * A throwaway loopback HTTP server plays the public web. The guard's address rule is covered in
 * `security.test.ts` with no seam; here `fixture: true` + `allowAddress` let the guard accept only
 * the loopback fixture so the redirect and budget code runs for real. `private.example` resolves to
 * 10.0.0.7 and is still refused. No real network is used.
 */

let server: Server;
let port = 0;
const hits: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    hits.push(path);
    if (path === "/ok") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(
        '<html><head><title>Hello</title></head><body><script>alert(1)</script><p onclick="x()">Hi &amp; bye</p></body></html>',
      );
      return;
    }
    if (path === "/redirect-private") {
      response.writeHead(302, { location: "http://private.example/secret" });
      response.end();
      return;
    }
    if (path === "/redirect-meta") {
      response.writeHead(301, {
        location: "http://169.254.169.254/latest/meta-data/",
      });
      response.end();
      return;
    }
    if (path === "/redirect-ok") {
      response.writeHead(302, { location: "/ok" });
      response.end();
      return;
    }
    if (path.startsWith("/loop")) {
      const n = Number(path.slice(5) || "0");
      response.writeHead(302, { location: `/loop${n + 1}` });
      response.end();
      return;
    }
    if (path === "/huge") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("x".repeat(4096));
      return;
    }
    if (path === "/slow") {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("late");
      }, 300);
      return;
    }
    if (path === "/image") {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }
    if (path === "/missing") {
      response.writeHead(404, { "content-type": "text/html" });
      response.end("nope");
      return;
    }
    response.writeHead(500);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Resolver for the fixture: public names are the loopback server; private stays private. */
const resolve = async (host: string) => {
  if (host === "private.example") return [{ address: "10.0.0.7", family: 4 }];
  return [{ address: "127.0.0.1", family: 4 }];
};

/** The guard fixture seam: accept the loopback fixture, refuse anything else non-public. */
const fixtureGuard = {
  resolve,
  fixture: true,
  allowAddress: (address: string) => address === "127.0.0.1",
};

const url = (path: string) => `http://public.example:${port}${path}`;

describe("redirects are re-validated", () => {
  test("a redirect to a private address is refused and never fetched", async () => {
    const before = hits.length;
    await expect(
      guardedGet({ url: url("/redirect-private"), guard: fixtureGuard }),
    ).rejects.toMatchObject({ code: "blocked_address", status: 403 });
    expect(hits.slice(before)).toEqual(["/redirect-private"]);
  });

  test("a redirect to the metadata address is refused", async () => {
    await expect(
      guardedGet({ url: url("/redirect-meta"), guard: fixtureGuard }),
    ).rejects.toMatchObject({ code: "blocked_address", status: 403 });
  });

  test("a redirect to another public path is followed and the final URL returned", async () => {
    const response = await guardedGet({
      url: url("/redirect-ok"),
      guard: fixtureGuard,
    });
    expect(response.status).toBe(200);
    expect(response.url).toContain("/ok");
    expect(response.body.toString()).toContain("Hello");
  });

  test("redirect loops stop at the redirect budget", async () => {
    await expect(
      guardedGet({
        url: url("/loop0"),
        guard: fixtureGuard,
        budget: { maxRedirects: 2 },
      }),
    ).rejects.toMatchObject({ code: "too_many_redirects", status: 508 });
  });
});

describe("budgets", () => {
  test("the request budget is enforced across calls sharing one state", async () => {
    const state = createBudgetState({ maxRequests: 1 });
    await guardedGet({ url: url("/ok"), guard: fixtureGuard, state });
    expect(state.requests).toBe(1);
    await expect(
      guardedGet({ url: url("/ok"), guard: fixtureGuard, state }),
    ).rejects.toMatchObject({ code: "budget_exceeded", status: 429 });
  });

  test("the byte budget is enforced and the response stops being read", async () => {
    await expect(
      guardedGet({
        url: url("/huge"),
        guard: fixtureGuard,
        budget: { maxBytes: 1024 },
      }),
    ).rejects.toMatchObject({ code: "budget_exceeded", status: 413 });
  });

  test("the deadline is enforced on a slow source", async () => {
    await expect(
      guardedGet({
        url: url("/slow"),
        guard: fixtureGuard,
        budget: { deadlineMs: 50, idleMs: 50 },
      }),
    ).rejects.toMatchObject({ code: "deadline_exceeded" });
  });
});

describe("capturePage", () => {
  const capture = (
    path: string,
    options: Parameters<typeof capturePage>[1] = {},
  ) => capturePage(url(path), { ...fixtureGuard, ...options });

  test("captures title, visible text and sanitised html", async () => {
    const page = await capture("/ok");
    expect(page.title).toBe("Hello");
    expect(page.text).toBe("Hi & bye");
    expect(page.html).not.toContain("<script");
    expect(page.html).not.toContain("onclick");
    expect(page.contentType).toBe("text/html");
    expect(page.status).toBe(200);
    expect(page.requests).toBe(1);
    expect(page.truncated).toBe(false);
  });

  test("an upstream 404 is a structured failure, not an empty page", async () => {
    await expect(capture("/missing")).rejects.toMatchObject({
      code: "upstream_status",
      status: 502,
    });
  });

  test("a non-text resource is refused", async () => {
    await expect(capture("/image")).rejects.toMatchObject({
      code: "unsupported_content",
      status: 415,
    });
  });

  test("the text cap truncates visibly", async () => {
    const page = await capture("/ok", { maxTextChars: 1 });
    expect(page.truncated).toBe(true);
    expect(page.text.endsWith("…")).toBe(true);
  });
});
