/**
 * The read-only public-page HTTP worker (WS-04; 09 §4: `POST /browse` for one public URL).
 *
 * Small on purpose, and dependency-free at runtime: the request body is capped at 16 KiB, every
 * route but `/health` needs the shared bearer secret compared in constant time, and one capture
 * runs at a time (a second caller gets 429 rather than a queued browser). Errors are structured:
 * `{ error: { code, message } }` with the refusal's own status.
 */
import { timingSafeEqual } from "node:crypto";
import { type CaptureOptions, capturePage } from "./capture";
import { BrowserError } from "./security";

export const MAX_BODY_BYTES = 16 * 1024;
export const MAX_URL_CHARS = 2048;
export const MIN_SECRET_CHARS = 24;

export type WorkerOptions = CaptureOptions & {
  /** Shared bearer secret; at least 24 characters, checked when the worker is built. */
  secret: string;
  /** Test seam for the capture, so the worker can be exercised without a socket. */
  capture?: typeof capturePage;
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function authorised(header: string | null, secret: string): boolean {
  const supplied = Buffer.from(header?.replace(/^Bearer /, "") ?? "");
  const expected = Buffer.from(secret);
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}

function errorResponse(error: unknown): Response {
  if (error instanceof BrowserError)
    return json(error.status, {
      error: { code: error.code, message: error.message },
    });
  return json(502, {
    error: {
      code: "browser_failed",
      message: error instanceof Error ? error.message : "Browser failed.",
    },
  });
}

/** Build the worker's `fetch` handler. */
export function createWorker(
  options: WorkerOptions,
): (request: Request) => Promise<Response> {
  if (options.secret.length < MIN_SECRET_CHARS)
    throw new Error(
      `BROWSER_SECRET must be at least ${MIN_SECRET_CHARS} characters.`,
    );
  const capture = options.capture ?? capturePage;
  let busy = false;

  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/health")
      return json(200, { ok: true, service: "orbo-browser", readOnly: true });
    if (!authorised(request.headers.get("authorization"), options.secret))
      return json(401, {
        error: { code: "unauthorized", message: "Unauthorized" },
      });
    if (request.method !== "POST" || url.pathname !== "/browse")
      return json(404, {
        error: { code: "not_found", message: "Not found" },
      });
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY_BYTES)
      return json(413, {
        error: {
          code: "body_too_large",
          message: "Request body exceeds 16 KiB.",
        },
      });
    const text = await request.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES)
      return json(413, {
        error: {
          code: "body_too_large",
          message: "Request body exceeds 16 KiB.",
        },
      });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    const target = (body as { url?: unknown } | null)?.url;
    if (
      typeof target !== "string" ||
      target.length === 0 ||
      target.length > MAX_URL_CHARS
    )
      return json(400, {
        error: { code: "invalid_url", message: "A valid URL is required." },
      });
    if (busy)
      return json(429, {
        error: { code: "busy", message: "Browser is busy. Retry shortly." },
      });
    // Per-request options only: the capture is always the snapshot-only `capturePage`, never a
    // test seam; `html: false` drops the sanitised markup from the response (text snapshot only).
    const { capture: _seam, ...captureOptions } = options;
    const includeHtml = (body as { html?: unknown } | null)?.html !== false;
    busy = true;
    try {
      const page = await capture(target, captureOptions);
      if (includeHtml) return json(200, page);
      const { html: _html, ...snapshot } = page;
      return json(200, snapshot);
    } catch (error) {
      return errorResponse(error);
    } finally {
      busy = false;
    }
  };
}
