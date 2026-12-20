/**
 * G10 - hosted/remote browser with live view.
 *
 * The live view is the existing screencast (`/stream`, Chrome DevTools frames pushed over a
 * websocket). What this module adds is the view surface's own contract: a session record the server
 * can list, a per-frame JPEG stream suitable for a noVNC-style viewer, and a small "visual editor"
 * that turns a drawn box on a live frame into a governed click or type. None of this bypasses the
 * gateway: the editor posts an intent to the server, which decides it like any other action.
 *
 * Playwright-free on purpose, so the contract is testable without a browser.
 */

export type RemoteBrowserSession = {
  botId: string;
  /** A hosted browser always has a live view, even when no human is watching. */
  live: boolean;
  viewport: { width: number; height: number };
  startedAt: string | null;
  running: boolean;
  /** How the view is transported: Chrome screencast frames over the computer's stream socket. */
  transport: "screencast";
};

/** A drawn region on a frame, in viewport pixels. The visual editor's output. */
export type VisualEditRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type VisualEditIntent =
  | { kind: "click"; region: VisualEditRegion }
  | { kind: "type"; region: VisualEditRegion; text: string };

const MAX_REGION = 4096;

export function validRegion(value: unknown): value is VisualEditRegion {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.x === "number" &&
    typeof r.y === "number" &&
    typeof r.width === "number" &&
    typeof r.height === "number" &&
    [r.x, r.y, r.width, r.height].every(
      (n) => Number.isFinite(n) && n >= 0 && n <= MAX_REGION,
    ) &&
    r.width > 0 &&
    r.height > 0
  );
}

/** Centre of the drawn region, which is where the click lands. */
export function regionCentre(region: VisualEditRegion): {
  x: number;
  y: number;
} {
  return {
    x: Math.round(region.x + region.width / 2),
    y: Math.round(region.y + region.height / 2),
  };
}

export function parseVisualEditIntent(value: unknown): VisualEditIntent | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!validRegion(record.region)) return null;
  if (record.kind === "click") return { kind: "click", region: record.region };
  if (record.kind === "type") {
    if (typeof record.text !== "string" || !record.text) return null;
    return { kind: "type", region: record.region, text: record.text };
  }
  return null;
}

/** The session as the view surface lists it. */
export function remoteSessionOf(input: {
  botId: string;
  running: boolean;
  startedAt: string | null;
  viewport: { width: number; height: number };
}): RemoteBrowserSession {
  return {
    botId: input.botId,
    live: input.running,
    viewport: input.viewport,
    startedAt: input.startedAt,
    running: input.running,
    transport: "screencast",
  };
}
