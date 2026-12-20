import { describe, expect, test } from "bun:test";
import {
  deriveAutonomy,
  evidenceStandard,
  formatIntentIndex,
  intentEvidenceCount,
  type MemoryIntent,
  mineIntents,
  parseIntents,
} from "../src/memory/intents";

const transcript = [
  "person: Please stop sending me a summary of every email.",
  "bot: Understood, I will only summarise the ones that need a reply.",
  "person: And stop asking me before you archive a newsletter, just do it.",
  "person: Like I said, stop sending me a summary of every email.",
  "bot: Got it.",
].join("\n");

describe("Memory v2 intent mining (G14)", () => {
  test("reads structured intents out of a fenced answer and drops malformed entries", () => {
    const intents = parseIntents(
      'Sure:\n```json\n{"intents":[{"kind":"correction","statement":"The person does not want every email summarised.","evidence":"stop sending me a summary of every email","occurrences":2},{"kind":"nonsense","statement":"x"},{"kind":"fact","statement":""},{"kind":"autonomy","statement":"Archive newsletters without asking.","evidence":"just do it","occurrences":2,"autonomy":"proactive"}]}\n```',
    );
    expect(intents).toHaveLength(2);
    expect(intents[0]).toMatchObject({
      kind: "correction",
      occurrences: 2,
      evidence: "stop sending me a summary of every email",
    });
    expect(intents[1]).toMatchObject({
      kind: "autonomy",
      autonomy: "proactive",
    });
  });

  test("prose with no JSON is no intents, and broken JSON throws so the queue retries", () => {
    expect(parseIntents("Nothing durable was said.")).toEqual([]);
    expect(() => parseIntents('{"intents": [broken]}')).toThrow();
  });

  test("the evidence standard keeps only intents whose quote is actually in the person's words", () => {
    // A model that invents a quote gets the intent dropped, not stored.
    const intents: MemoryIntent[] = [
      {
        kind: "correction",
        statement: "The person does not want every email summarised.",
        evidence: "stop sending me a summary of every email",
        occurrences: 2,
      },
      {
        kind: "correction",
        statement: "The person wants every email archived.",
        evidence: "archive every email right now",
        occurrences: 2,
      },
      {
        kind: "fact",
        statement: "The person is in Berlin.",
        evidence: null,
        occurrences: 1,
      },
    ];
    const kept = evidenceStandard(intents, transcript);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.statement).toContain("every email summarised");
  });

  test("a correction about acting on its own becomes an autonomy preference only when repeated", () => {
    const once: MemoryIntent[] = [
      {
        kind: "correction",
        statement: "Ask me first before archiving a newsletter.",
        evidence: "ask me first",
        occurrences: 1,
      },
    ];
    expect(deriveAutonomy(once)).toEqual([]);
    const twice: MemoryIntent[] = [
      { ...once[0], occurrences: 2 } as MemoryIntent,
    ];
    const derived = deriveAutonomy(twice);
    expect(derived).toHaveLength(1);
    expect(derived[0]).toMatchObject({
      kind: "autonomy",
      autonomy: "confirm",
      occurrences: 2,
    });
    const proactive = deriveAutonomy([
      {
        kind: "correction",
        statement: "Archive newsletters on your own without asking.",
        evidence: "just do it",
        occurrences: 2,
      },
    ]);
    expect(proactive[0]?.autonomy).toBe("proactive");
  });

  test("mineIntents combines evidence and derived autonomy, deduplicated", () => {
    const out = mineIntents(
      [
        {
          kind: "correction",
          statement: "Do not ask before archiving newsletters.",
          evidence: "stop asking me before you archive a newsletter",
          occurrences: 2,
        },
        {
          kind: "fact",
          statement: "The person does not want every email summarised.",
          evidence: "summary of every email",
          occurrences: 1,
        },
      ],
      transcript,
    );
    expect(out.map((intent) => intent.kind)).toEqual([
      "correction",
      "fact",
      "autonomy",
    ]);
    expect(out.find((intent) => intent.kind === "autonomy")?.autonomy).toBe(
      "proactive",
    );
  });

  test("repeated corrections rank first in the injected index", () => {
    const index = formatIntentIndex([
      {
        kind: "fact",
        statement: "The person is in Berlin.",
        evidence: "i am in berlin",
        occurrences: 1,
      },
      {
        kind: "correction",
        statement: "The person does not want every email summarised.",
        evidence: "stop sending me a summary of every email",
        occurrences: 3,
      },
    ]);
    expect(index.indexOf("corrected 3 times")).toBeGreaterThan(-1);
    expect(index.indexOf("corrected 3 times")).toBeLessThan(
      index.indexOf("Berlin"),
    );
    expect(
      intentEvidenceCount({
        kind: "fact",
        statement: "x",
        evidence: "x",
        occurrences: 0,
      }),
    ).toBe(1);
  });
});
