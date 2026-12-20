/**
 * G9 - the persistent "forever box": one Chromium profile per Bot that is never evicted for being
 * idle or over the browser cap, so its cookies, logins and open tabs are still there tomorrow.
 *
 * Opt-in per Bot through `POST /forever` on the computer, which is what the server's
 * `PUT /api/computers/:botId/forever` pushes to. Off by default: an ordinary profile still follows
 * the cap and idle sweep. A forever box keeps its browser resident, so the cap counts only the
 * ordinary browsers against it.
 */
export type ForeverRegistry = {
  isForever(botId: string): boolean;
  setForever(botId: string, on: boolean): void;
  list(): string[];
  /** Bots that must not be evicted right now. */
  protectedFrom(botIds: Iterable<string>): Set<string>;
};

export function createForeverRegistry(): ForeverRegistry {
  const boxes = new Set<string>();
  return {
    isForever: (botId) => boxes.has(botId),
    setForever: (botId, on) => {
      if (on) boxes.add(botId);
      else boxes.delete(botId);
    },
    list: () => [...boxes].sort(),
    protectedFrom: (botIds) => {
      const kept = new Set<string>();
      for (const botId of botIds) if (boxes.has(botId)) kept.add(botId);
      return kept;
    },
  };
}

/** Whether a Bot's browser may be closed by the idle sweep or the cap. */
export function evictable(
  botId: string,
  forever: ForeverRegistry,
  reason: "cap" | "idle" | "request",
): boolean {
  if (reason === "request") return true;
  return !forever.isForever(botId);
}
