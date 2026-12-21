import { describe, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { mkdtemp, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { startEgressFilter, stopEgressFilter } from "../src/egress";
import { requireChromium } from "./browser-required";

/**
 * A Bot's browser must not send WebRTC traffic around the egress filter.
 *
 * Chromium sends STUN over UDP straight past an HTTP proxy unless it is told not to, so a page in a
 * `deny_all` Bot's browser could still talk to the network through `RTCPeerConnection`. Launched
 * through the real profile path, with the filter running as it does on a computer, a STUN server on
 * this machine's network address counts the packets that arrive.
 *
 * Runs by default. It launches a real Chromium, so a machine without Playwright or its browser fails
 * loudly with the install command rather than skipping:
 *
 *   cd agent-orbo-computer && bun install && bunx playwright install chromium
 */
const lan = Object.values(networkInterfaces())
  .flat()
  .find(
    (entry) => entry && entry.family === "IPv4" && !entry.internal,
  )?.address;

describe("WebRTC from a Bot's browser", () => {
  test("sends no UDP around the proxy", async () => {
    await requireChromium();
    // A STUN probe needs an address that is not loopback: Chromium's ICE layer discards STUN
    // candidates on 127.0.0.1, so a loopback server could never count a packet even if WebRTC were
    // leaking. There is no skip when the host has no LAN interface; the test says what it needs.
    if (!lan) {
      throw new Error(
        "This test needs a non-loopback IPv4 network interface for Chromium's STUN probe to be observable. Connect the machine to a network (Wi-Fi, Ethernet, or a virtual adapter) and run it again.",
      );
    }
    const udp = createSocket("udp4");
    let packets = 0;
    udp.on("message", () => {
      packets += 1;
    });
    await new Promise<void>((resolve) => udp.bind(0, "0.0.0.0", resolve));
    const site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("<p>page</p>", {
          headers: { "content-type": "text/html" },
        }),
    });
    await startEgressFilter({ env: {} });
    // Fresh specifier: Bun shares one module registry across every test file in a run, so a bare
    // `../src/profiles` would pin this module to an earlier file's environment.
    const { createProfiles } = await import(
      `../src/profiles?webrtc-proxy=${Date.now()}`
    );
    const root = await mkdtemp(join(tmpdir(), "orbo-webrtc-"));
    const profiles = createProfiles(root);
    const bot = "webrtc-test";
    try {
      const page = await profiles.page(bot);
      await page.goto(`http://127.0.0.1:${site.port}/`);
      await page.evaluate(
        async ({ host, port }) => {
          const connection = new RTCPeerConnection({
            iceServers: [{ urls: `stun:${host}:${port}` }],
          });
          connection.createDataChannel("probe");
          await connection.setLocalDescription(await connection.createOffer());
          await new Promise((resolve) => setTimeout(resolve, 3_000));
          connection.close();
        },
        { host: lan, port: udp.address().port },
      );
      expect(packets).toBe(0);
    } finally {
      await profiles.stop(bot).catch(() => undefined);
      await stopEgressFilter();
      site.stop(true);
      udp.close();
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);
});
