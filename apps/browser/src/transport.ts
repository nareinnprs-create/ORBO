/**
 * DNS-pinned, budgeted GET for the public-page worker (WS-04; 08 §2).
 *
 * Every request — the page, a redirect target, a subresource — is validated first and then dialled
 * through the addresses that were validated (`lookup` is answered from the checked list), so a name
 * cannot resolve to a public address for the check and a private one for the connection. Redirects
 * are never followed blindly: each `Location` is resolved and re-validated by the same guard, up to
 * `maxRedirects`, and a redirect to a blocked address is a refusal rather than a fetch.
 *
 * Budgets are counted across the whole capture: request count (default 50, the ported worker
 * limit), redirect count (default 5), total bytes (default 5 MB) and one deadline (default 40 s).
 * Exceeding any of them is a structured `BrowserError`, never a silent truncation.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  BrowserError,
  type GuardOptions,
  type ValidatedTarget,
  validateUrl,
} from "./security";

export type Budget = {
  /** Most HTTP requests one capture may make, the main document included. */
  maxRequests: number;
  /** Most redirects one capture may follow before refusing. */
  maxRedirects: number;
  /** Most response bytes read across the whole capture. */
  maxBytes: number;
  /** Wall-clock ceiling for the whole capture. */
  deadlineMs: number;
  /** Per-socket idle timeout. */
  idleMs: number;
};

export const DEFAULT_BUDGET: Budget = {
  maxRequests: 50,
  maxRedirects: 5,
  maxBytes: 5_000_000,
  deadlineMs: 40_000,
  idleMs: 10_000,
};

export type FetchBudgets = Partial<Budget>;

/** What one GET may ask for. `accept` and `resourceType` let the HTML renderer reuse the guard. */
export type GuardedGet = {
  url: string;
  headers?: Record<string, string>;
  /** Capture-wide counters; shared by the main page and every subresource it loads. */
  state?: BudgetState;
  budget?: FetchBudgets;
  guard?: GuardOptions;
  signal?: AbortSignal;
  /** Redirects followed before refusing. Subresources pass 0: a stylesheet or image never redirects. */
  maxRedirects?: number;
};

/** Mutable counters one capture shares across requests. */
export type BudgetState = {
  requests: number;
  redirects: number;
  bytes: number;
  deadlineAt: number;
  /** The limits this state was created with, so a second call without a budget keeps them. */
  budget?: Budget;
};

export function createBudgetState(
  budget: FetchBudgets = {},
  now = Date.now,
): BudgetState {
  const merged = { ...DEFAULT_BUDGET, ...budget };
  return {
    requests: 0,
    redirects: 0,
    bytes: 0,
    deadlineAt: now() + merged.deadlineMs,
    budget: merged,
  };
}

export type GuardedResponse = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  /** Final URL after redirects; re-validated, so it is always a public target. */
  url: string;
  contentType: string;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Headers a response may pass to the HTML renderer: no cookies, no encodings, no hop-by-hop. */
const DROPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "content-encoding",
  "transfer-encoding",
  "content-length",
  "location",
  "refresh",
  "connection",
  "keep-alive",
]);

function remainingMs(
  state: BudgetState,
  budget: Budget,
  now = Date.now,
): number {
  const left = state.deadlineAt - now();
  if (left <= 0)
    throw new BrowserError(
      "deadline_exceeded",
      "The capture exceeded its time budget.",
      504,
    );
  return Math.min(left, budget.idleMs);
}

/**
 * One guarded GET, following redirects only after re-validating each target.
 *
 * `headers` are the caller's request headers; `accept-encoding: identity` and a fixed user agent
 * are added so the body is plain bytes of known length. The socket is pinned to the addresses
 * `validateUrl` checked.
 */
export async function guardedGet(
  options: GuardedGet,
): Promise<GuardedResponse> {
  // A caller that brings its own state (a capture shared across subresources) still gets its own
  // budget for THIS request when it passed one; absent a budget the shared state keeps the
  // limits it was created with.
  const state = options.state ?? createBudgetState(options.budget);
  const budget = {
    ...DEFAULT_BUDGET,
    ...state.budget,
    ...options.budget,
  };
  const maxRedirects = options.maxRedirects ?? budget.maxRedirects;
  let current = options.url;
  let redirects = 0;

  for (;;) {
    const target = await validateUrl(current, options.guard);
    if (state.requests + 1 > budget.maxRequests)
      throw new BrowserError(
        "budget_exceeded",
        `The capture exceeded its request budget of ${budget.maxRequests}.`,
        429,
      );
    state.requests += 1;
    const response = await pinnedRequest(target, {
      headers: options.headers,
      signal: options.signal,
      timeoutMs: remainingMs(state, budget),
      maxBytes: budget.maxBytes - state.bytes,
    });
    state.bytes += response.body.length;
    if (state.bytes > budget.maxBytes)
      throw new BrowserError(
        "budget_exceeded",
        `The capture exceeded its size budget of ${budget.maxBytes} bytes.`,
        413,
      );
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.location;
      // A 3xx with no Location is just a response with that status, not a redirect to follow.
      if (!location) return toGuardedResponse(target, response);
      if (redirects + 1 > maxRedirects)
        throw new BrowserError(
          "too_many_redirects",
          `The page redirected more than ${maxRedirects} time(s).`,
          508,
        );
      redirects += 1;
      state.redirects += 1;
      // Re-validated HERE, before the next request is even attempted: a redirect to a blocked
      // address is a refusal, never a connection to it.
      current = new URL(location, target.url).toString();
      await validateUrl(current, options.guard);
      continue;
    }
    return toGuardedResponse(target, response);
  }
}

function toGuardedResponse(
  target: ValidatedTarget,
  response: RawResponse,
): GuardedResponse {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers)) {
    if (!DROPPED_RESPONSE_HEADERS.has(key) && value !== undefined)
      headers[key] = value;
  }
  return {
    status: response.status,
    headers,
    body: response.body,
    url: target.url.toString(),
    contentType:
      (response.headers["content-type"] ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase() ?? "",
  };
}

type RawResponse = {
  status: number;
  headers: Record<string, string | undefined>;
  body: Buffer;
};

function pinnedRequest(
  target: ValidatedTarget,
  options: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    maxBytes: number;
  },
): Promise<RawResponse> {
  const { url, addresses } = target;
  const entries = addresses.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
  const first = entries[0];
  if (!first)
    throw new BrowserError(
      "unresolvable",
      "The host resolved to no address.",
      502,
    );
  const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(
        error instanceof BrowserError
          ? error
          : new BrowserError(
              "upstream_failed",
              error instanceof Error
                ? error.message
                : "The source could not be read.",
              502,
            ),
      );
    };
    const request = transport(
      url,
      {
        method: "GET",
        signal: options.signal,
        headers: {
          "user-agent": "ORBO-Browser/0.1 (read-only public-page reader)",
          accept: "text/html,application/xhtml+xml,*/*;q=0.5",
          "accept-encoding": "identity",
          ...options.headers,
        },
        lookup: (_hostname, lookupOptions, callback) => {
          if (typeof lookupOptions === "object" && lookupOptions?.all) {
            callback(null, entries as never);
          } else {
            callback(null, first.address, first.family);
          }
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          // Stop reading the moment the capture-wide size budget is crossed.
          if (size > options.maxBytes) {
            response.destroy();
            fail(
              new BrowserError(
                "budget_exceeded",
                "The capture exceeded its size budget.",
                413,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", fail);
        response.on("end", () => {
          if (settled) return;
          settled = true;
          const headers: Record<string, string | undefined> = {};
          for (const [key, value] of Object.entries(response.headers)) {
            if (value !== undefined)
              headers[key] = Array.isArray(value) ? value.join(", ") : value;
          }
          resolve({
            status: response.statusCode ?? 502,
            headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    request.setTimeout(options.timeoutMs, () => {
      request.destroy(
        new BrowserError(
          "deadline_exceeded",
          "The source did not answer in time.",
          504,
        ),
      );
    });
    request.on("error", fail);
    request.end();
  });
}
