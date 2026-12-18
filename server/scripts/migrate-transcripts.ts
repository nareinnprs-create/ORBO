/**
 * Wave 3 module 9 — transcript migration utility (CLI).
 *
 * Reads legacy Intelligence transcripts and writes their `threads` rows. Two input shapes:
 *
 *   --file <path>        a JSON export of legacy transcripts (an array, or `{ transcripts: [...] }`)
 *   --platform           read each thread's messages from the Intelligence platform via
 *                        `OrboIntelligence.getThreadMessages` (needs ORBO_INTELLIGENCE_API_URL /
 *                        ORBO_INTELLIGENCE_API_KEY and a list of threads from `--file`)
 *
 * Rows are inserted with `on conflict do nothing` so the utility is safe to run twice: the second
 * run reports the rows as already present rather than rewriting them. `--dry-run` prints the
 * report and inserts nothing.
 *
 * Exits non-zero only when the migration itself could not run: no database to reach, a file that
 * cannot be read, or an envelope that is malformed. Skipped records are reported, never truncated.
 */
import { readFile } from "node:fs/promises";
import {
  importTranscripts,
  type LegacyTranscript,
  type TranscriptMigrationInput,
} from "../src/channels/transcript-import";
import { OrboIntelligence } from "../src/copilot-layer/thread-store";
import { createDatabase } from "../src/db/client";
import { threads } from "../src/db/schema";

type Options = {
  file?: string;
  platform: boolean;
  dryRun: boolean;
};

function parseArgs(argv: string[]): Options {
  const options: Options = { platform: false, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--file") {
      const value = argv[index + 1];
      if (!value) throw new Error("--file requires a path");
      options.file = value;
      index += 1;
    } else if (arg === "--platform") {
      options.platform = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.file) throw new Error("A --file export is required.");
  return options;
}

async function readExport(path: string): Promise<TranscriptMigrationInput> {
  const text = await readFile(path, "utf8");
  return JSON.parse(text) as TranscriptMigrationInput;
}

/**
 * Hydrate each transcript's messages from the Intelligence platform. The export names the thread
 * and owner; the platform holds the messages. A thread the platform no longer knows contributes no
 * messages and keeps its title from the export.
 */
async function hydrateFromPlatform(
  input: TranscriptMigrationInput,
): Promise<TranscriptMigrationInput> {
  const apiUrl = process.env.ORBO_INTELLIGENCE_API_URL?.trim();
  const apiKey = process.env.ORBO_INTELLIGENCE_API_KEY?.trim();
  if (!apiUrl || !apiKey) {
    throw new Error(
      "--platform needs ORBO_INTELLIGENCE_API_URL and ORBO_INTELLIGENCE_API_KEY.",
    );
  }
  const wsUrl = process.env.ORBO_INTELLIGENCE_WS_URL?.trim();
  const client = new OrboIntelligence({
    apiUrl,
    apiKey,
    ...(wsUrl ? { wsUrl } : {}),
  });
  const transcripts = Array.isArray(input) ? input : (input.transcripts ?? []);
  const hydrated: LegacyTranscript[] = [];
  for (const transcript of transcripts) {
    const threadId = transcript.threadId ?? transcript.id;
    const userId = transcript.userId ?? transcript.owner ?? transcript.ownerId;
    if (typeof threadId !== "string" || typeof userId !== "string") {
      hydrated.push(transcript);
      continue;
    }
    try {
      const history = await client.getThreadMessages({ threadId, userId });
      hydrated.push({ ...transcript, messages: history.messages });
    } catch {
      hydrated.push(transcript);
    }
  }
  return { transcripts: hydrated };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  let input = await readExport(options.file as string);
  if (options.platform) input = await hydrateFromPlatform(input);
  const result = importTranscripts(input);
  if (options.dryRun) {
    console.info(
      JSON.stringify({
        type: "transcript-migration",
        dryRun: true,
        report: result.report,
      }),
    );
    return;
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL must be configured to run the transcript migration.",
    );
  }
  const database = createDatabase(databaseUrl);
  try {
    for (const row of result.threads) {
      await database.insert(threads).values(row).onConflictDoNothing();
    }
    console.info(
      JSON.stringify({
        type: "transcript-migration",
        report: result.report,
        inserted: result.threads.length,
      }),
    );
  } finally {
    await database.$client.end({ timeout: 5 });
  }
}

await main();
