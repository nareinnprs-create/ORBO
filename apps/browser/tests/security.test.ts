import { describe, expect, test } from "bun:test";
import { BrowserError, isPublicAddress, validateUrl } from "../src/security";

/**
 * The public-page guard (WS-04; ported from the upstream `security.test.ts`).
 *
 * No DNS and no socket: the resolver is a map of canned answers. What is under test is the rule
 * set — protocol, credentials, ports, local names, every non-public IPv4/IPv6 range, IPv4-mapped
 * and NAT64 spellings, and the shared egress policy on top.
 */

const publicHosts: Record<string, string[]> = {
  "example.com": ["93.184.216.34"],
  "dual.example": ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"],
};

const resolver = async (host: string) =>
  (publicHosts[host] ?? []).map((address) => ({
    address,
    family: address.includes(":") ? 6 : 4,
  }));

describe("isPublicAddress", () => {
  test("public unicast addresses pass", () => {
    expect(isPublicAddress("93.184.216.34")).toBe(true);
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
    expect(isPublicAddress("2a00:1450:4001:80f::200e")).toBe(true);
  });

  test("loopback, private and special IPv4 ranges are refused", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "100.100.100.200",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "192.0.2.1",
      "198.18.0.1",
      "203.0.113.5",
    ])
      expect(isPublicAddress(address)).toBe(false);
  });

  test("IPv6 loopback, ULA, link-local and documentation are refused", () => {
    for (const address of [
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "64:ff9b::a00:1",
    ])
      expect(isPublicAddress(address)).toBe(false);
  });

  test("IPv4-mapped and NAT64 spellings of a blocked IPv4 are refused", () => {
    expect(isPublicAddress("::ffff:127.0.0.1")).toBe(false);
    expect(isPublicAddress("::ffff:7f00:1")).toBe(false);
    expect(isPublicAddress("::ffff:169.254.169.254")).toBe(false);
    expect(isPublicAddress("64:ff9b::7f00:1")).toBe(false);
    expect(isPublicAddress("::ffff:8.8.8.8")).toBe(true);
  });

  test("non-addresses are not public", () => {
    expect(isPublicAddress("example.com")).toBe(false);
    expect(isPublicAddress("")).toBe(false);
  });
});

describe("validateUrl", () => {
  test("accepts a public http(s) URL and returns the resolved addresses", async () => {
    const target = await validateUrl("https://example.com/page", {
      resolve: resolver,
    });
    expect(target.url.href).toBe("https://example.com/page");
    expect(target.addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  test("refuses non-http protocols, credentials and non-standard ports", async () => {
    for (const url of [
      "file:///etc/passwd",
      "ftp://example.com/",
      "javascript:alert(1)",
      "gopher://example.com/",
    ])
      await expect(
        validateUrl(url, { resolve: resolver }),
      ).rejects.toMatchObject({
        code: "invalid_url",
        status: 400,
      });
    await expect(
      validateUrl("https://user:pass@example.com/", { resolve: resolver }),
    ).rejects.toMatchObject({ code: "invalid_url" });
    await expect(
      validateUrl("https://example.com:8443/", { resolve: resolver }),
    ).rejects.toMatchObject({ code: "invalid_url" });
  });

  test("refuses local hostnames without asking DNS", async () => {
    let asked = 0;
    const resolve = async (host: string) => {
      asked++;
      return resolver(host);
    };
    for (const url of [
      "http://localhost/",
      "http://app.localhost/",
      "http://printer.local/",
    ])
      await expect(validateUrl(url, { resolve })).rejects.toMatchObject({
        code: "blocked_address",
        status: 403,
      });
    expect(asked).toBe(0);
  });

  test("refuses a name that resolves to any private address", async () => {
    const resolve = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    await expect(
      validateUrl("https://split.example/", { resolve }),
    ).rejects.toBeInstanceOf(BrowserError);
    await expect(
      validateUrl("https://split.example/", { resolve }),
    ).rejects.toMatchObject({ code: "blocked_address" });
  });

  test("refuses a literal metadata or loopback address", async () => {
    await expect(
      validateUrl("http://169.254.169.254/latest/meta-data/", {
        resolve: resolver,
      }),
    ).rejects.toMatchObject({ code: "blocked_address" });
    await expect(
      validateUrl("http://[::1]:80/", { resolve: resolver }),
    ).rejects.toMatchObject({ code: "blocked_address" });
  });

  test("an unresolvable name is an upstream error, not a block", async () => {
    await expect(
      validateUrl("https://missing.example/", { resolve: resolver }),
    ).rejects.toMatchObject({ code: "unresolvable", status: 502 });
  });

  test("the deployment egress policy is enforced on top of the public rules", async () => {
    const policy = {
      mode: "allowlist_only" as const,
      rules: [{ type: "domain" as const, value: "allowed.example" }],
    };
    const resolve = async () => [{ address: "93.184.216.34", family: 4 }];
    await expect(
      validateUrl("https://blocked.example/", { resolve, policy }),
    ).rejects.toMatchObject({ code: "blocked_by_policy", status: 403 });
    const allowed = await validateUrl("https://allowed.example/", {
      resolve,
      policy,
    });
    expect(allowed.url.hostname).toBe("allowed.example");
  });

  test("a deny_all policy refuses even a public address", async () => {
    await expect(
      validateUrl("https://example.com/", {
        resolve: resolver,
        policy: { mode: "deny_all", rules: [] },
      }),
    ).rejects.toMatchObject({ code: "blocked_by_policy" });
  });
});
