import { cutAtCodeUnits } from "../channels/text";
import { MAX_RESULT_CHARS, type McpCallResult } from "./mcp";

/**
 * Shared plumbing for the Gmail and Google Calendar REST adapters.
 *
 * WHY A SHARED MODULE. Both adapters speak to `googleapis.com` with the same bearer token, the same
 * failure wording, the same result capping and the same redaction rule. Two copies of that would be
 * two places for one of them to stop stripping a token out of an error sentence.
 *
 * REDACTION. Google occasionally echoes the credential it rejected in an error body. Everything a
 * tool returns is handed to a model and a failure sentence is copied into `audit_events`, so the
 * token the caller supplied is removed from any text before it leaves this module. The token is
 * never logged and never placed in a result by this code.
 */

/** Long enough for a slow listing, short enough that a Bot's turn is not held open on it. */
const REQUEST_TIMEOUT_MS = 30_000;

/** How many items a listing returns before the model is reading a mailbox rather than an answer. */
export const PAGE_SIZE = 25;

/**
 * What a Google refusal looks like, without the token.
 *
 * Kept as a value rather than thrown so the adapter can turn it into a normal `isError` result,
 * which is what the store records and what the model sees.
 */
export type GoogleFailure = { ok: false; message: string };

export type GoogleResponse = { ok: true; response: Response };

export type GoogleConnection = { url: string; token?: string };

/** Replace any occurrence of the bearer token in text that is about to leave the adapter. */
export function redactToken(text: string, token: string | undefined): string {
  if (!token) return text;
  return text.split(token).join("[REDACTED]");
}

/**
 * Google's own sentence out of a failed response, with the caller's token removed.
 *
 * For a 403 this is where Google names the API that is not enabled and gives the console URL,
 * which is the difference between a fix and a guess. The token is stripped because the body is
 * vendor-controlled and a rejected token is exactly what an error body may echo.
 */
async function failureDetail(
  response: Response,
  token: string,
): Promise<string> {
  const body = await response.text().catch(() => "");
  let detail = "";
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string")
      detail = parsed.error.message;
  } catch {
    // Not JSON. The status alone is still worth saying.
  }
  return redactToken(detail, token);
}

/**
 * One request to a Google REST API, with the caller's own token.
 *
 * `token` is never optional in practice — Gmail and Calendar are `user-oauth`, so the store has
 * already refused a call with nobody's credential before this module is reached — but it is typed
 * optional by the shared connection shape, so a missing one is named rather than sent as
 * `Bearer undefined`.
 */
export async function googleRequest(
  connection: GoogleConnection,
  service: string,
  path: string,
  init: {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    query?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<GoogleResponse | GoogleFailure> {
  if (!connection.token) {
    return { ok: false, message: "No credential was available for this call." };
  }

  const url = new URL(`${connection.url.replace(/\/+$/, "")}${path}`);
  for (const [key, value] of Object.entries(init.query ?? {})) {
    url.searchParams.set(key, value);
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${connection.token}`,
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method ?? "GET",
      headers,
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const message =
      error instanceof Error && error.name === "TimeoutError"
        ? `${service} did not answer in time.`
        : `${service} could not be reached: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, message: redactToken(message, connection.token) };
  }

  if (!response.ok) {
    const detail = await failureDetail(response, connection.token);
    return {
      ok: false,
      message: detail
        ? `${service} refused this request (${response.status}): ${detail}`
        : `${service} refused this request (${response.status}).`,
    };
  }

  return { ok: true, response };
}

/**
 * Text as an MCP result, through the one shape the Drive adapter also uses.
 *
 * The empty case is the one that matters: a search that matched nothing has to SAY so, because an
 * empty string reads to a model as "the tool had nothing to say" and gets filled in from memory.
 */
export function asResult(
  text: string,
  token: string | undefined,
): McpCallResult {
  const joined = redactToken(text.trim(), token);
  if (joined === "") {
    return {
      text: "The tool returned no content. Nothing was found, so there is nothing here to answer from.",
      isError: false,
      truncated: false,
    };
  }
  if (joined.length <= MAX_RESULT_CHARS) {
    return { text: joined, isError: false, truncated: false };
  }
  return {
    text: `${cutAtCodeUnits(joined, MAX_RESULT_CHARS)}\n\n[truncated: the tool returned ${joined.length} characters]`,
    isError: false,
    truncated: true,
  };
}

export function failure(
  message: string,
  token: string | undefined,
): McpCallResult {
  return { text: redactToken(message, token), isError: true, truncated: false };
}

/**
 * Parse a JSON body without letting the parser's own message quote the body.
 *
 * A 200 is not a promise of JSON, and `JSON.parse` reports failure by quoting the input it choked
 * on. A vendor body that echoed a token would otherwise reach an error sentence through the parser.
 */
export async function readJson<T>(
  response: Response,
  token: string | undefined,
  service: string,
): Promise<{ ok: true; value: T } | GoogleFailure> {
  try {
    return { ok: true, value: (await response.json()) as T };
  } catch {
    return {
      ok: false,
      message: redactToken(
        `${service} answered with something that is not JSON.`,
        token,
      ),
    };
  }
}

/** A non-empty string argument, trimmed, or null. */
export function stringArg(
  args: Record<string, unknown>,
  key: string,
): string | null {
  const value = args[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** An argument that may be a string or a string array, as the non-empty strings it names. */
export function stringListArg(
  args: Record<string, unknown>,
  key: string,
): string[] | null {
  const value = args[key];
  if (typeof value === "string") return value.trim() ? [value.trim()] : null;
  if (!Array.isArray(value)) return null;
  const items = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : null;
}
