import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Fails the calling test with the install command when Playwright is missing or its Chromium was
 * never downloaded. These suites run unconditionally: a machine without the browser reports the
 * missing prerequisite instead of silently skipping the guarantees.
 */
export async function requireChromium(): Promise<typeof import("playwright")> {
  let playwright: typeof import("playwright");
  try {
    playwright = await import("playwright");
  } catch {
    throw new Error(
      "This test drives a real Chromium and needs Playwright: run `cd agent-orbo-computer && bun install`, then `bunx playwright install chromium`.",
    );
  }
  const executable = playwright.chromium.executablePath();
  if (!executable || !existsSync(executable)) {
    throw new Error(
      `Playwright's Chromium is not installed (expected at ${executable || "an unknown path"}). Run \`bunx playwright install chromium\` in agent-orbo-computer.`,
    );
  }
  return playwright;
}

/** True when the repository's own Playwright package is installed (for spy-based suites). */
export function playwrightInstalled(): boolean {
  return existsSync(
    join(import.meta.dir, "../node_modules/playwright/package.json"),
  );
}
