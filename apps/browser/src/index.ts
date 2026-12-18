/**
 * Entrypoint for the read-only public-page worker (`apps/browser`).
 *
 * Loopback by default (the server reaches it on the compose network by service name). The bearer
 * secret is required up front: a worker that started without one would be an open fetch proxy.
 * `ORBO_BROWSER_EGRESS_POLICY` may carry a JSON egress policy (the same shape the computer's
 * `/egress-policy` accepts); absent, every public http(s) address on 80/443 is reachable.
 */
import { parseEgressPolicy } from "../../../agent-orbo-computer/src/egress";
import { createWorker, MIN_SECRET_CHARS } from "./worker";

const secret = process.env.BROWSER_SECRET ?? "";
if (secret.length < MIN_SECRET_CHARS)
  throw new Error(
    `BROWSER_SECRET must be at least ${MIN_SECRET_CHARS} characters.`,
  );

let policy: ReturnType<typeof parseEgressPolicy> | undefined;
const rawPolicy = process.env.ORBO_BROWSER_EGRESS_POLICY?.trim();
if (rawPolicy) {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawPolicy);
  } catch {
    throw new Error("ORBO_BROWSER_EGRESS_POLICY must be JSON.");
  }
  const parsed = parseEgressPolicy(parsedJson);
  if (!parsed.ok)
    throw new Error(`ORBO_BROWSER_EGRESS_POLICY: ${parsed.error}`);
  policy = parsed;
}

const hostname = process.env.BROWSER_HOST ?? "127.0.0.1";
const port = Number(process.env.BROWSER_PORT ?? 4311);
const handler = createWorker({
  secret,
  ...(policy?.ok ? { policy: policy.policy } : {}),
});

const server = Bun.serve({ hostname, port, fetch: handler });
console.info(
  JSON.stringify({
    type: "orbo-browser-listening",
    hostname,
    port: server.port,
    readOnly: true,
  }),
);
