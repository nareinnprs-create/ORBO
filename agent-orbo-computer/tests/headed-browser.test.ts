import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The optional full browser, driven as the container drives it.
 *
 * Runs by default. It needs a real Chromium, so a machine without Playwright or its browser fails
 * loudly with the install command rather than skipping:
 *
 *   cd agent-orbo-computer && bun install && bunx playwright install chromium
 *
 * The computer starts and owns Xvfb itself on Linux. Wrapping this command in xvfb-run would hide
 * display allocation bugs by giving Chromium a second display it does not own. On Windows and macOS
 * the desktop session provides the display.
 */
import { requireChromium } from "./browser-required";

const TOKEN = "headed-browser-test-token";
const BOT = "headed-browser";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        reject(new Error("The port probe did not return a TCP address."));
        return;
      }
      probe.close(() => resolve(address.port));
    });
  });
}

let base = "";
let root = "";

/**
 * The fixture page is served over loopback HTTP rather than a `data:` URL: `/navigate` refuses
 * anything that is not http(s), so a `data:` target is answered 400 and never loads.
 */
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () =>
    new Response(
      "<body></body><script>document.body.textContent=navigator.userAgent+'\\nwebdriver='+navigator.webdriver</script>",
      { headers: { "content-type": "text/html; charset=utf-8" } },
    ),
});

function api(path: string, init?: RequestInit) {
  return fetch(`${base}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-orbo-bot-id": BOT,
      "x-orbo-computer-token": TOKEN,
      ...(init?.headers ?? {}),
    },
  });
}

beforeAll(async () => {
  await requireChromium();
  root = await mkdtemp(join(tmpdir(), "agent-computer-headed-"));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  process.env.ORBO_COMPUTER_TOKEN = TOKEN;
  process.env.ORBO_COMPUTER_BROWSER_MODE = "headed";
  process.env.PORT = String(port);
  process.env.PROFILES_DIR = join(root, "profiles");
  process.env.WORKSPACE_DIR = join(root, "workspace");
  // No API server pushes this computer a network policy, so it browses before one arrives.
  process.env.EGRESS_POLICY_REQUIRED = "0";
  await mkdir(process.env.PROFILES_DIR, { recursive: true });
  await import(`../src/index?headed=${Date.now()}`);
}, 60_000);

afterAll(async () => {
  await api("/computers/stop", { method: "POST" }).catch(() => undefined);
  site.stop(true);
  await rm(root, { recursive: true, force: true });
}, 30_000);

describe("a browser a person can take over", () => {
  test("is full Chromium rather than the headless shell", async () => {
    const navigated = await api("/navigate", {
      method: "POST",
      body: JSON.stringify({ url: `http://127.0.0.1:${site.port}/` }),
    });
    expect(navigated.status).toBe(200);

    const read = await api("/read");
    const body = (await read.json()) as { text?: string };
    expect(body.text).not.toContain("HeadlessChrome");
    expect(body.text).toContain("webdriver=false");
  }, 30_000);
});
