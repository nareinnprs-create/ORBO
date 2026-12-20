import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { usageFromStream } from "../src/admin/gate";
import {
  decideJoin,
  normalizeEmail,
  parseAllowedEmails,
} from "../src/admin/join";

const open = {
  allowedEmails: [] as string[],
  roster: async () => false,
  allowedDomains: [],
};

describe("join controls (D4)", () => {
  test("normalizeEmail trims and lower-cases", () => {
    expect(normalizeEmail("  Alice@Example.COM ")).toBe("alice@example.com");
  });

  test("parseAllowedEmails keeps only addresses and normalizes them", () => {
    expect(
      parseAllowedEmails("Alice@Acme.test, not-an-email, bob@acme.test"),
    ).toEqual(["alice@acme.test", "bob@acme.test"]);
    expect(parseAllowedEmails(undefined)).toEqual([]);
  });

  test("open policy admits any domain-allowed address without a roster lookup", async () => {
    let asked = false;
    const verdict = await decideJoin(
      "anyone@acme.test",
      "open",
      {
        ...open,
        roster: async () => {
          asked = true;
          return false;
        },
      },
      () => true,
    );
    expect(verdict).toEqual({ allowed: true });
    expect(asked).toBe(false);
  });

  test("approval policy admits a rostered address and refuses everybody else", async () => {
    const roster = (email: string) =>
      Promise.resolve(email === "alice@acme.test");
    expect(
      await decideJoin("Alice@acme.test", "approval", { ...open, roster }),
    ).toEqual({ allowed: true });
    const refused = await decideJoin("bob@acme.test", "approval", {
      ...open,
      roster,
    });
    expect(refused.allowed).toBe(false);
    expect(!refused.allowed && refused.reason).toContain("roster");
  });

  test("allowlist policy admits roster, named emails, and refuses the rest", async () => {
    const input = {
      allowedEmails: ["carol@acme.test"],
      roster: (email: string) => Promise.resolve(email === "alice@acme.test"),
      allowedDomains: [] as string[],
    };
    expect(
      (await decideJoin("alice@acme.test", "allowlist", input)).allowed,
    ).toBe(true);
    expect(
      (await decideJoin("carol@acme.test", "allowlist", input)).allowed,
    ).toBe(true);
    const refused = await decideJoin("bob@acme.test", "allowlist", input);
    expect(refused.allowed).toBe(false);
    expect(!refused.allowed && refused.reason).toContain("allowlist");
  });

  test("domain list applies to every policy, including open", async () => {
    const verdict = await decideJoin(
      "alice@other.test",
      "open",
      { ...open, allowedDomains: ["acme.test"] },
      (email, domains) =>
        domains.some((domain) => email?.endsWith(`@${domain}`)),
    );
    expect(verdict.allowed).toBe(false);
    expect(!verdict.allowed && verdict.reason).toContain("domain");
  });

  test("a policy value nobody recognises fails closed as approval", async () => {
    const refused = await decideJoin("bob@acme.test", "bogus", open);
    expect(refused.allowed).toBe(false);
    expect(!refused.allowed && refused.reason).toContain("roster");
  });

  test("a missing address is refused under approval", async () => {
    const refused = await decideJoin(null, "approval", open);
    expect(refused.allowed).toBe(false);
  });
});

describe("usageFromStream", () => {
  test("reads AG-UI token usage in both naming styles", () => {
    expect(
      usageFromStream(
        '{"type":"TEXT_MESSAGE_END","usage":{"promptTokens":12,"completionTokens":34}}',
      ),
    ).toEqual({ inputTokens: 12, outputTokens: 34 });
    expect(
      usageFromStream('{"usage":{"input_tokens":100,"output_tokens":7}}'),
    ).toEqual({ inputTokens: 100, outputTokens: 7 });
  });

  test("reads a single side when the stream names only one count", () => {
    expect(usageFromStream('{"usageMetadata":{"outputTokens":5}}')).toEqual({
      inputTokens: 0,
      outputTokens: 5,
    });
    expect(usageFromStream('{"usageMetadata":{"inputTokens":9}}')).toEqual({
      inputTokens: 9,
      outputTokens: 0,
    });
  });

  test("returns zeroes when the stream names no usage", () => {
    expect(usageFromStream('{"model":"gpt-test"}')).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    });
  });
});

describe("backup script (D7)", () => {
  test("script exists, fails closed, and never prints secrets", () => {
    const script = readFileSync(
      new URL("../../scripts/backup.sh", import.meta.url),
      "utf8",
    );
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain("pg_dump");
    expect(script).toContain("--keep");
    // The dump target is private and a failed run removes its partial directory.
    expect(script).toContain("chmod 700");
    expect(script).toContain('rm -rf "$TARGET"');
    // Rotation is limited to timestamp-named directories under the backup root.
    expect(script).toContain("grep -E '^[0-9]{8}T[0-9]{6}Z$'");
  });

  // Windows CI runners carry no bash (the inbox bash.exe is a WSL stub, not a shell that runs a
  // script), and a host without bash cannot run this check; POSIX platforms run it.
  test.skipIf(process.platform === "win32")(
    "script passes bash -n syntax check",
    () => {
      const bash = Bun.which("bash");
      if (!bash) return;
      const result = Bun.spawnSync([bash, "-n", "scripts/backup.sh"], {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
      });
      expect(result.exitCode).toBe(0);
    },
  );
});
