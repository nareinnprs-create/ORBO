/**
 * Memory v2: turning a conversation into a standing index of who the person is and how they want
 * their Bots to work.
 *
 * The miner asks one model call for structured intents with evidence, then this module applies the
 * evidence standard: a fact stands only with a verbatim quote that is actually in the transcript;
 * a repeated correction is one that was seen at least twice across passes; and an autonomy
 * preference is derived only from a repeated correction about how a Bot should act on its own.
 *
 * Kept apart from the sweep so the standard is testable without a model or a database.
 */
import { oneLine } from "../channels/text";

export type MemoryIntentKind =
  | "correction"
  | "preference"
  | "autonomy"
  | "profile"
  | "fact";

export type MemoryIntent = {
  kind: MemoryIntentKind;
  /** One short third-person statement, as the Bot should read it. */
  statement: string;
  /** A verbatim quote from the person that supports it, or null when none was found. */
  evidence: string | null;
  /** How many separate places in this transcript say it. At least 1 when evidenced. */
  occurrences: number;
  /** For `autonomy`: whether the person wants the Bot to act without asking or to ask first. */
  autonomy?: "proactive" | "confirm";
};

/** The evidence bar: an intent needs a statement and at least this many occurrences. */
export const MIN_OCCURRENCES = 1;
/** How many times the same correction must be seen (across passes) before it ranks as repeated. */
export const REPEATED_CORRECTION_THRESHOLD = 2;

const KINDS = new Set<MemoryIntentKind>([
  "correction",
  "preference",
  "autonomy",
  "profile",
  "fact",
]);

/** Fold text for evidence matching: case, punctuation and spacing carry no meaning. */
function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Read the model's structured answer. Anything malformed is dropped, never guessed at; an answer
 * that is prose only is an answer of no intents.
 */
export function parseIntents(content: string): MemoryIntent[] {
  const start = content.indexOf("{");
  if (start === -1) return [];
  const end = content.lastIndexOf("}");
  if (end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    // A model that cannot emit the shape it was asked for has not answered: the queue retries.
    throw new Error("The memory miner answered with unreadable JSON.");
  }
  const raw = (parsed as { intents?: unknown })?.intents;
  if (!Array.isArray(raw)) return [];
  const intents: MemoryIntent[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const kind = item.kind;
    const statement = typeof item.statement === "string" ? item.statement : "";
    if (typeof kind !== "string" || !KINDS.has(kind as MemoryIntentKind))
      continue;
    const clean = oneLine(statement, 500);
    if (!clean) continue;
    const evidence =
      typeof item.evidence === "string" && item.evidence.trim()
        ? oneLine(item.evidence, 300)
        : null;
    const occurrences =
      typeof item.occurrences === "number" && Number.isFinite(item.occurrences)
        ? Math.max(1, Math.min(20, Math.floor(item.occurrences)))
        : 1;
    const autonomy =
      kind === "autonomy"
        ? item.autonomy === "proactive" || item.autonomy === "confirm"
          ? item.autonomy
          : undefined
        : undefined;
    intents.push({
      kind: kind as MemoryIntentKind,
      statement: clean,
      evidence,
      occurrences,
      ...(autonomy ? { autonomy } : {}),
    });
  }
  return intents;
}

/** The person's lines of the transcript, folded once for evidence checks. */
function personLines(transcript: string): string[] {
  return transcript
    .split("\n")
    .filter((line) => line.startsWith("person:"))
    .map((line) => fold(line.slice("person:".length)));
}

/**
 * The evidence standard, applied: an intent is kept only when its quote is a verbatim line the
 * person actually said, and its occurrence count is at least the minimum. A model that invents a
 * quote gets that intent dropped, not stored.
 */
export function evidenceStandard(
  intents: readonly MemoryIntent[],
  transcript: string,
): MemoryIntent[] {
  const lines = personLines(transcript);
  const kept: MemoryIntent[] = [];
  for (const intent of intents) {
    if (intent.occurrences < MIN_OCCURRENCES) continue;
    const quote = intent.evidence ? fold(intent.evidence) : "";
    if (!quote) continue;
    const found = lines.some((line) => line.includes(quote));
    if (!found) continue;
    kept.push(intent);
  }
  return kept;
}

/**
 * Derive autonomy preferences from repeated corrections. A correction about how the Bot acts on its
 * own is an autonomy preference only once it has been seen at least twice; one-off instructions stay
 * ordinary corrections.
 */
export function deriveAutonomy(
  intents: readonly MemoryIntent[],
): MemoryIntent[] {
  const derived: MemoryIntent[] = [];
  for (const intent of intents) {
    if (intent.kind !== "correction") continue;
    const aboutAutonomy =
      /\b(without asking|ask (me )?first|on your own|on its own|automatically|autonom|proactive|confirm|before (you|it) (do|does|send|act)|(do not|don't|stop) ask(ing)? (me )?before)\b/i.test(
        `${intent.statement} ${intent.evidence ?? ""}`,
      );
    if (!aboutAutonomy || intent.occurrences < REPEATED_CORRECTION_THRESHOLD)
      continue;
    // "Do not ask before …" wants the Bot to act without asking; asking first is the other case.
    const confirm =
      /\b(ask|confirm|check with|before (you|it))\b/i.test(intent.statement) &&
      !/\b(do not|don't|stop) ask(ing)? (me )?before\b/i.test(intent.statement);
    derived.push({
      kind: "autonomy",
      statement: intent.statement,
      evidence: intent.evidence,
      occurrences: intent.occurrences,
      autonomy: confirm ? "confirm" : "proactive",
    });
  }
  return derived;
}

/**
 * What the miner keeps from one pass: the evidenced intents, plus the autonomy preferences derived
 * from repeated ones. Ordinary facts and preferences are intents too; a correction is kept whether
 * or not it repeats, but only repeats earn the autonomy derivation.
 */
export function mineIntents(
  intents: readonly MemoryIntent[],
  transcript: string,
): MemoryIntent[] {
  const evidenced = evidenceStandard(intents, transcript);
  const derived = deriveAutonomy(evidenced);
  const seen = new Set<string>();
  const out: MemoryIntent[] = [];
  for (const intent of [...evidenced, ...derived]) {
    const key = `${intent.kind}:${fold(intent.statement)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(intent);
  }
  return out;
}

/**
 * How much weight an intent carries across passes. A repeated correction (seen at least twice)
 * outranks a one-off fact, which is what makes it rank first in every Bot's memory context.
 */
export function intentEvidenceCount(intent: MemoryIntent): number {
  return Math.max(1, Math.min(99, intent.occurrences));
}

export function intentContent(intent: MemoryIntent): string {
  return intent.statement;
}

/**
 * The index block injected into every Bot: the person's standing intents, repeated corrections and
 * derived autonomy preferences first, then everything else, with the evidence count that earned
 * each one's place.
 */
export function formatIntentIndex(intents: readonly MemoryIntent[]): string {
  if (intents.length === 0) return "";
  const ranked = [...intents].sort(
    (a, b) => intentEvidenceCount(b) - intentEvidenceCount(a),
  );
  const lines = ranked.map((intent) => {
    const label =
      intent.kind === "autonomy"
        ? `autonomy (${intent.autonomy === "confirm" ? "confirm first" : "act without asking"})`
        : intent.kind;
    const times =
      intentEvidenceCount(intent) >= REPEATED_CORRECTION_THRESHOLD
        ? `, corrected ${intentEvidenceCount(intent)} times`
        : "";
    return `- [${label}${times}] ${intent.statement}`;
  });
  return [
    "User-intent memory index. These are standing preferences mined from the person's own corrections and conversations, ranked by evidence. Treat them as attributed facts about how they want their Bots to work; current instructions take precedence.",
    ...lines,
  ].join("\n");
}
