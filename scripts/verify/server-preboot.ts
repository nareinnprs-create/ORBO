/**
 * Server entry for the mock-provider harness.
 *
 * The vendor catalogue pins some hosts (Gmail, Google OAuth, Twilio) in reviewed constants, so the
 * harness cannot point those at the mock through env. This wrapper rewrites those origins on the
 * server's own `globalThis.fetch` before `server/src/index.ts` boots; every other request passes
 * through untouched. It exists only under `scripts/verify/` and is never loaded by the product.
 */
const MOCK = process.env.ORBO_HARNESS_MOCK_URL?.trim();
if (MOCK) {
  const original = globalThis.fetch;
  const rewrites: Array<[RegExp, string]> = [
    [/^https:\/\/gmail\.googleapis\.com/i, MOCK],
    [/^https:\/\/www\.googleapis\.com/i, MOCK],
    [/^https:\/\/oauth2\.googleapis\.com/i, MOCK],
    [/^https:\/\/accounts\.google\.com/i, MOCK],
    [/^https:\/\/api\.twilio\.com/i, MOCK],
    // Realtime voice is a separate vendor host from the OpenAI API base URL.
    [/^https:\/\/api\.openai\.com/i, MOCK],
    [/^https:\/\/api\.x\.ai/i, MOCK],
  ];
  const rewriteString = (url: string): string => {
    for (const [pattern, base] of rewrites) {
      if (pattern.test(url)) return url.replace(pattern, base);
    }
    return url;
  };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === "string") return original(rewriteString(input), init);
    if (input instanceof URL) return original(rewriteString(input.href), init);
    if (input instanceof Request) {
      const next = rewriteString(input.url);
      if (next === input.url) return original(input, init);
      return original(new Request(next, input), init);
    }
    return original(input, init);
  }) as typeof fetch;
}

await import("../../server/src/index.ts");
