/**
 * Which addresses the read-only public-page worker may reach (WS-04; 08 §2).
 *
 * The egress rule engine in `agent-orbo-computer/src/egress.ts` is imported rather than copied:
 * `server/src/computer/policy-network.ts` re-exports the same `egressDecision` the API server uses
 * to refuse a computer navigation, so the public-page worker and the computer agree on every
 * address. On top of that, public-page reading refuses every non-public IPv4/IPv6 range (loopback,
 * private, CGNAT, ULA, documentation, multicast, reserved) whatever the deployment's egress policy
 * says: this worker has no interactive browser, no logins and no reason to touch anything but the
 * open web.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  type EgressPolicy,
  egressDecision,
  isAlwaysDenied,
} from "../../../agent-orbo-computer/src/egress";

export type ResolvedAddress = { address: string; family: number };

/** What a request asked for: the URL, the policy judging it, and an optional test resolver. */
export type GuardOptions = {
  /** Deployment egress policy; absent means the public-page defaults apply (allow all public). */
  policy?: EgressPolicy;
  /** Resolver seam, so tests never ask real DNS. Defaults to `dns.lookup(all: true)`. */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /**
   * Test-only seam for a loopback fixture: the transport tests exercise redirect and budget
   * behaviour against a local HTTP server, so the address rule and standard-port check are relaxed
   * for that fixture only. Never set from configuration, a request, or the worker entrypoint;
   * `security.test.ts` covers the real rules with no seam.
   */
  fixture?: boolean;
  /**
   * Test-only: with `fixture`, replaces the public-address predicate for the local test server.
   * Receives the host and each resolved address, so a test can allow its loopback fixture and
   * still block any other non-public answer.
   */
  allowAddress?: (address: string, host: string) => boolean;
};

/** Structured refusal, carrying the HTTP status the worker answers with. */
export class BrowserError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BrowserError";
  }
}

const PUBLIC_POLICY: EgressPolicy = { mode: "allow_all", rules: [] };

/** Ranges a public-page reader never connects to. `egressDecision` adds metadata/link-local on top. */
const NON_PUBLIC_V4: readonly [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const NON_PUBLIC_V6: readonly [string, number][] = [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

function v4Number(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function v4In(address: string, base: string, prefix: number): boolean {
  const a = v4Number(address);
  const b = v4Number(base);
  if (a === null || b === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (a & mask) >>> 0 === (b & mask) >>> 0;
}

/** Expand an IPv6 literal to eight 16-bit groups, or null when it is not one. */
function v6Groups(address: string): number[] | null {
  const text = address.toLowerCase().split("%")[0] ?? "";
  if (isIP(text) !== 6) return null;
  const [head = "", tail] = text.split("::");
  const parse = (part: string) =>
    part
      ? part.split(":").map((group) => {
          if (group.includes(".")) {
            const v4 = v4Number(group);
            return v4 === null ? Number.NaN : (v4 >>> 16) & 0xffff;
          }
          return Number.parseInt(group, 16);
        })
      : [];
  let groups: number[];
  if (text.includes("::")) {
    const left = parse(head);
    const right = parse(tail);
    const zeros = Array.from(
      { length: 8 - left.length - right.length },
      () => 0,
    );
    // A dotted-quad tail counts as two groups already split above.
    groups = [...left, ...zeros, ...right];
  } else {
    const single = parse(text);
    // Embedded IPv4 (e.g. ::ffff:1.2.3.4 written without `::`) contributes two groups.
    groups =
      single.length === 5 && text.includes(".")
        ? [0, 0, 0, 0, 0, ...single.slice(2)]
        : single;
  }
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g))) return null;
  return groups;
}

function v6In(address: string, base: string, prefix: number): boolean {
  const a = v6Groups(address);
  const b = v6Groups(base);
  if (!a || !b) return false;
  let remaining = prefix;
  for (let i = 0; i < 8 && remaining > 0; i++) {
    const bits = Math.min(16, remaining);
    const mask = bits === 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
    if (((a[i] ?? 0) & mask) !== ((b[i] ?? 0) & mask)) return false;
    remaining -= bits;
  }
  return true;
}

/** The IPv4 address carried in an IPv4-mapped or NAT64 IPv6 address, or null. */
function embeddedV4(address: string): string | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  const groups = v6Groups(address);
  if (!groups) return null;
  const isMapped =
    groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  const isNat64 =
    groups[0] === 0x64 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((g) => g === 0);
  if (!isMapped && !isNat64) return null;
  const hi = groups[6] ?? 0;
  const lo = groups[7] ?? 0;
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".");
}

/**
 * True only for globally routable unicast addresses.
 *
 * IPv4-mapped (`::ffff:127.0.0.1`) and NAT64 (`64:ff9b::a00:1`) spellings are unwrapped to the IPv4
 * they reach before judging, so an IPv6 literal cannot smuggle a loopback or metadata address past
 * the IPv4 ranges. `isAlwaysDenied` from the shared egress engine stays the metadata guard.
 */
export function isPublicAddress(input: string): boolean {
  const address = input
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (isAlwaysDenied(address)) return false;
  const version = isIP(address);
  if (version === 4) {
    return !NON_PUBLIC_V4.some(([base, prefix]) => v4In(address, base, prefix));
  }
  if (version === 6) {
    const mapped = embeddedV4(address);
    if (mapped) return isPublicAddress(mapped);
    return !NON_PUBLIC_V6.some(([base, prefix]) => v6In(address, base, prefix));
  }
  return false;
}

export type ValidatedTarget = {
  url: URL;
  addresses: ResolvedAddress[];
};

/**
 * Refuse anything but an http(s) URL on ports 80/443 without credentials whose host is public.
 *
 * The URL checks are local and happen before DNS. DNS answers are all checked: a name that resolves
 * to even one non-public address is refused, so a split answer cannot be steered to the bad one.
 * The shared `egressDecision` is asked with the same resolved list, which keeps this worker and the
 * computer on one rule engine.
 */
export async function validateUrl(
  input: string,
  options: GuardOptions = {},
): Promise<ValidatedTarget> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new BrowserError("invalid_url", "A valid URL is required.", 400);
  }
  if (!["http:", "https:"].includes(url.protocol))
    throw new BrowserError(
      "invalid_url",
      "Only public HTTP(S) URLs without credentials are allowed.",
      400,
    );
  if (url.username || url.password)
    throw new BrowserError(
      "invalid_url",
      "Only public HTTP(S) URLs without credentials are allowed.",
      400,
    );
  if (url.port && !options.fixture && !["80", "443"].includes(url.port))
    throw new BrowserError(
      "invalid_url",
      "Only standard web ports are allowed.",
      400,
    );
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname)
    throw new BrowserError("invalid_url", "A valid URL is required.", 400);
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local")
  )
    throw new BrowserError(
      "blocked_address",
      "Local addresses are blocked.",
      403,
    );

  let addresses: ResolvedAddress[];
  if (isIP(hostname) !== 0) {
    addresses = [{ address: hostname, family: isIP(hostname) === 6 ? 6 : 4 }];
  } else {
    const resolve =
      options.resolve ??
      (async (host: string) => {
        const answers = await lookup(host, { all: true });
        return answers.map((entry) => ({
          address: entry.address,
          family: entry.family === 6 ? 6 : 4,
        }));
      });
    try {
      addresses = await resolve(hostname);
    } catch {
      throw new BrowserError(
        "unresolvable",
        `${hostname} could not be resolved.`,
        502,
      );
    }
  }
  if (addresses.length === 0)
    throw new BrowserError(
      "unresolvable",
      `${hostname} could not be resolved.`,
      502,
    );
  if (
    addresses.some((entry) => {
      if (options.fixture && options.allowAddress)
        return !options.allowAddress(entry.address, hostname);
      return !isPublicAddress(entry.address);
    })
  )
    throw new BrowserError(
      "blocked_address",
      "Private or special network addresses are blocked.",
      403,
    );
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const decision = egressDecision(
    options.policy ?? PUBLIC_POLICY,
    hostname,
    port,
    options.fixture ? [] : addresses.map((entry) => entry.address),
  );
  if (!decision.allowed)
    throw new BrowserError("blocked_by_policy", decision.reason, 403);
  return { url, addresses };
}
