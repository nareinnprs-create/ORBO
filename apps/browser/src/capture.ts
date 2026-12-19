/**
 * Capturing one public page as a text snapshot (WS-04; 08 §2).
 *
 * The page is fetched once through `guardedGet` (DNS-pinned, redirects re-validated, budgets
 * enforced). The snapshot is a text/html capture: `{ url, title, text, html, contentType }` where
 * `text` is the visible text with scripts/styles removed and whitespace collapsed, capped at
 * `maxTextChars`. No JavaScript is executed, no cookies are kept, nothing is written: the worker is
 * read-only by construction. This is a snapshot-only worker (no headless browser, no screenshot);
 * callers that need a rendered page use the Bot's computer (`agent-orbo-computer`).
 *
 * `html` is the sanitised markup kept for callers that want structure: script, style, iframe, object,
 * embed, form, link and meta tags are removed, as are inline event handlers and `javascript:` URLs.
 * It is still untrusted content and must be rendered as text, never as markup, by any caller.
 */

import { BrowserError, type GuardOptions } from "./security";
import {
  type BudgetState,
  createBudgetState,
  type FetchBudgets,
  guardedGet,
} from "./transport";

export type CaptureOptions = {
  /** Optional deployment egress policy applied on top of the public-address rules. */
  policy?: GuardOptions["policy"];
  budget?: FetchBudgets;
  /** Most visible text returned. Default 30 000 characters, the ported worker's cap. */
  maxTextChars?: number;
  /** Most sanitised HTML returned. Default 500 000 characters. */
  maxHtmlChars?: number;
  /** Resolver seam for tests. */
  resolve?: GuardOptions["resolve"];
  /** Test-only loopback-fixture seam, forwarded to the guard. Never set in production. */
  fixture?: GuardOptions["fixture"];
  /** Test-only address seam, forwarded to the guard with `fixture`. Never set in production. */
  allowAddress?: GuardOptions["allowAddress"];
  signal?: AbortSignal;
  /** Test transport seam: replaces the socket call for a validated target. */
  get?: typeof guardedGet;
};

export type PageCapture = {
  url: string;
  title: string;
  text: string;
  html: string;
  contentType: string;
  status: number;
  bytes: number;
  requests: number;
  redirects: number;
  /** True when the page exceeded a limit and the capture reports that honestly. */
  truncated: boolean;
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  copy: "©",
  reg: "®",
  trade: "™",
};

/** Decode the HTML entities a page's text carries; numeric entities are handled by code point. */
export function decodeEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi,
    (whole, entity: string) => {
      if (entity.startsWith("#")) {
        const code =
          entity[1]?.toLowerCase() === "x"
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
        try {
          return String.fromCodePoint(code);
        } catch {
          return whole;
        }
      }
      return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
    },
  );
}

/** The page title from `<title>`, trimmed and entity-decoded, or "" when absent. */
export function extractTitle(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return match
    ? decodeEntities(match[1] ?? "")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

/** Tags removed whole, with their contents, before visible text is extracted. */
const STRIPPED_ELEMENTS =
  /<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1>/gi;

/** Visible text: entities decoded, whitespace collapsed to single spaces and trimmed. */
export function htmlToText(html: string): string {
  const withoutScripts = html.replace(STRIPPED_ELEMENTS, " ");
  const withoutTags = withoutScripts.replace(/<[^>]*>/g, " ");
  return decodeEntities(withoutTags).replace(/\s+/g, " ").trim();
}

const DANGEROUS_TAG =
  /<\/?(?:script|style|iframe|frame|object|embed|applet|form|input|button|textarea|select|option|link|meta|base)\b[^>]*>/gi;

/** Remove the active content a snapshot never needs; keeps text and ordinary markup. */
export function sanitizeHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(DANGEROUS_TAG, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(
      /(href|src|xlink:href)\s*=\s*(?:"\s*(?:javascript|data|vbscript):[^"]*"|'\s*(?:javascript|data|vbscript):[^']*')/gi,
      '$1="#"',
    );
}

function isHtml(contentType: string): boolean {
  return contentType === "text/html" || contentType === "application/xhtml+xml";
}

function isText(contentType: string): boolean {
  return (
    isHtml(contentType) ||
    contentType.startsWith("text/") ||
    contentType === "application/json" ||
    contentType === "application/xml"
  );
}

function cap(
  value: string,
  max: number,
): { value: string; truncated: boolean } {
  if (value.length <= max) return { value, truncated: false };
  return { value: `${value.slice(0, max)}…`, truncated: true };
}

/**
 * Capture one public page.
 *
 * Refusals throw `BrowserError` with a stable `code` and the status the worker answers with; an
 * upstream error, an over-budget page, a redirect to a blocked address and a non-text resource are
 * all distinguished rather than collapsed into one generic failure.
 */
export async function capturePage(
  input: string,
  options: CaptureOptions = {},
): Promise<PageCapture> {
  const state: BudgetState = createBudgetState(options.budget);
  const get = options.get ?? guardedGet;
  const response = await get({
    url: input,
    state,
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.policy || options.resolve || options.fixture
      ? {
          guard: {
            ...(options.policy ? { policy: options.policy } : {}),
            ...(options.resolve ? { resolve: options.resolve } : {}),
            ...(options.fixture ? { fixture: options.fixture } : {}),
            ...(options.allowAddress
              ? { allowAddress: options.allowAddress }
              : {}),
          },
        }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (response.status >= 400)
    throw new BrowserError(
      "upstream_status",
      `Source returned HTTP ${response.status}.`,
      502,
    );
  if (!isText(response.contentType))
    throw new BrowserError(
      "unsupported_content",
      `Source returned unsupported content type "${response.contentType || "unknown"}".`,
      415,
    );
  const raw = response.body.toString("utf8");
  const html = isHtml(response.contentType);
  const title = html ? extractTitle(raw) : "";
  const text = html ? htmlToText(raw) : raw.replace(/\s+/g, " ").trim();
  const cappedText = cap(text, options.maxTextChars ?? 30_000);
  const cappedHtml = cap(
    html ? sanitizeHtml(raw) : "",
    options.maxHtmlChars ?? 500_000,
  );
  return {
    url: response.url,
    title,
    text: cappedText.value,
    html: cappedHtml.value,
    contentType: response.contentType,
    status: response.status,
    bytes: response.body.length,
    requests: state.requests,
    redirects: state.redirects,
    truncated: cappedText.truncated || cappedHtml.truncated,
  };
}
