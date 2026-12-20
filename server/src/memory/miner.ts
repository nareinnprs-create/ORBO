/**
 * One model call for the facts a conversation is worth keeping. Not a Bot and not a turn: a fact
 * is not said to anybody and is not part of the conversation it came from, so there is no runtime
 * work and no thread to hold.
 */

import { oneLine } from "../channels/text";
import { chatCompletionsUrl } from "../routing/model";
import { type MemoryIntent, parseIntents } from "./intents";

/** Rules, not an example: a model copies an example's wording as readily as its shape. */
const INSTRUCTION = [
  "You build a user-intent memory for a personal assistant the person later reviews.",
  "Read the conversation and answer with the intents it reveals: corrections the person made to a Bot, standing preferences, background, ongoing work, people and things that matter to them.",
  "Each intent is one object: `kind` is one of correction, preference, autonomy, profile, fact; `statement` is one short third-person sentence; `evidence` is a short verbatim quote of what the person actually said; `occurrences` is how many separate places in this conversation say it.",
  "A correction is the person telling the Bot it did something wrong or should do it differently. Count repeated corrections separately, and when a correction is about acting without asking or asking first, give it kind autonomy and `autonomy` either proactive or confirm.",
  "Leave out anything already stale or trivially temporary, and leave out the conversation's scaffolding (greetings, small talk, your own suggestions).",
  "Answer with JSON only: an object with one key `intents`, a possibly empty array of those objects.",
].join(" ");

export type MemoryMinerOptions = {
  /** The model to ask, from the tenant package. */
  model: string;
  /** Resolved per call, so a rotated credential is picked up without a restart. */
  resolveApiKey: () => Promise<string | null>;
  environment?: Record<string, string | undefined>;
  /** Injectable so a test drives this without a network. */
  fetchImpl?: typeof fetch;
  /** How long one call may take before it is given up on. */
  timeoutMs?: number;
};

/** The raw facts, as the model said them. Filtering and capping are the sweep's job. */
export type MemoryMiner = (excerpt: string) => Promise<string[] | null>;

/** The structured intents, before the evidence standard is applied by the sweep. */
export type MemoryIntentMiner = (
  excerpt: string,
) => Promise<MemoryIntent[] | null>;

/** No key resolves to null and is not retried; a provider error throws, so the queue retries it. */
export function createMemoryMiner(options: MemoryMinerOptions) {
  const call = options.fetchImpl ?? fetch;

  const ask = async (excerpt: string): Promise<string | null> => {
    const apiKey = await options.resolveApiKey();
    if (!apiKey) return null;

    const response = await call(
      chatCompletionsUrl(options.environment ?? process.env),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: options.model,
          messages: [
            { role: "system", content: INSTRUCTION },
            { role: "user", content: excerpt },
          ],
          // Reasoning tokens come out of this budget, so a cap sized for the answer alone 400s.
          max_completion_tokens: 1024,
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      },
    );

    if (!response.ok) {
      // Capped: this lands on the work item's row, and an HTML error page would land there whole.
      const detail = oneLine(await response.text().catch(() => ""), 200);
      throw new Error(
        `The model refused to mine a conversation: ${response.status} ${detail}`.trim(),
      );
    }

    const body = (await response.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") return null;
    return content;
  };

  const mine = async (excerpt: string): Promise<string[] | null> => {
    const content = await ask(excerpt);
    if (content === null) return null;
    return parseFacts(content);
  };

  const mineIntents: MemoryIntentMiner = async (excerpt) => {
    const content = await ask(excerpt);
    if (content === null) return null;
    return parseIntents(content);
  };

  return Object.assign(mine, { intents: mineIntents });
}

/**
 * The `facts` array out of the answer, fences and prose around it notwithstanding.
 *
 * No brace at all is prose saying nothing was worth keeping, which is an answer of zero facts, not
 * a failure. Braces that fail to parse throw: the queue retries, and a model that cannot emit the
 * shape it was asked for has not answered.
 */
function parseFacts(content: string): string[] {
  const start = content.indexOf("{");
  if (start === -1) return [];
  const end = content.lastIndexOf("}");
  if (end <= start) return [];
  const parsed = JSON.parse(content.slice(start, end + 1)) as unknown;
  const facts = (parsed as { facts?: unknown }).facts;
  if (!Array.isArray(facts)) return [];
  return facts.filter((fact): fact is string => typeof fact === "string");
}
