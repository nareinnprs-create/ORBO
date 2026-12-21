/**
 * The local mock-provider server stack, as a module.
 *
 * `scripts/verify/live-harness.ts` runs scenarios against a real server booted this way, and the
 * smoke journey (`tests/smoke/journey.test.ts`) uses the same boot to run with no deployment at
 * all: real server, scratch Postgres schema, every external vendor pointed at the local mock
 * providers. This file is the boot half of the harness; the scenarios and the CLI stay there.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type MockProvider, startMockProviders } from "./mock-providers";

export const ROOT = resolve(import.meta.dir, "..", "..");
export const SERVER_DIR = join(ROOT, "server");

/** Vendor hostnames the catalogue pins, rewritten to the mock server before the server boots. */
const VENDOR_HOSTS: RegExp[] = [
  /^https:\/\/gmail\.googleapis\.com/i,
  /^https:\/\/www\.googleapis\.com/i,
  /^https:\/\/oauth2\.googleapis\.com/i,
  /^https:\/\/accounts\.google\.com/i,
  /^https:\/\/api\.twilio\.com/i,
];

export type LocalServer = {
  url: string;
  wsUrl: string;
  mock: MockProvider;
  schema: string;
  /** The per-run key the server encrypts stored credentials with. */
  keyEncryptionKey: string;
  /** The server child's accumulated log, for diagnostics on failure. */
  log(): string;
  /** Stop the server child and the mock providers, and drop the scratch schema unless kept. */
  stop(): Promise<void>;
};

type PostgresClient = {
  unsafe(query: string, params?: never[]): Promise<unknown>;
  end(options?: { timeout?: number }): Promise<void>;
};
type Postgres = (
  url: string,
  options: Record<string, unknown>,
) => PostgresClient;

let postgresModule: Postgres | undefined;
async function postgres(): Promise<Postgres> {
  if (!postgresModule) {
    // The server's own postgres client, so no new dependency is needed to reach the scratch DB.
    postgresModule = (
      await import(
        join(SERVER_DIR, "node_modules", "postgres", "src", "index.js")
      )
    ).default as Postgres;
  }
  return postgresModule;
}

export type SqlTag = <T = Record<string, unknown>>(
  query: string,
  params?: unknown[],
) => Promise<T[]>;

export function makeSqlTag(databaseUrl: string, schema: string): SqlTag {
  return async <T = Record<string, unknown>>(
    query: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    const client = (await postgres())(databaseUrl, {
      max: 1,
      onnotice: () => {},
      connect_timeout: 5,
      idle_timeout: 5,
    });
    try {
      // Every statement resolves against the scratch schema first, so a cast written as
      // `'value'::credential_kind` names this run's enum type rather than `public`'s.
      await client.unsafe(`set search_path to "${schema}", public`);
      return (await client.unsafe(query, params as never[])) as unknown as T[];
    } finally {
      await client.end({ timeout: 1 });
    }
  };
}

/** Run the server's drizzle migrations against a fresh scratch schema. */
export async function migrateScratchSchema(
  databaseUrl: string,
  schema: string,
): Promise<void> {
  const sqlTag = makeSqlTag(databaseUrl, schema);
  const schemaExists = await sqlTag<{ nspname: string }>(
    "select nspname from pg_namespace where nspname = $1",
    [schema],
  );
  if (!schemaExists[0]) {
    await sqlTag(`create schema "${schema}"`);
  }
  // The scratch schema needs `vector`; an extension's schema cannot be changed, so it is
  // installed into `public` (where pgvector's image already puts it) before the tables run.
  const extension = await sqlTag<{ extnamespace: string }>(
    "select n.nspname as extnamespace from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'vector'",
  );
  if (!extension[0]) {
    await sqlTag("create extension vector");
  } else if (extension[0].extnamespace !== "public") {
    throw new Error(
      `pgvector is installed in schema "${extension[0].extnamespace}", not public. Drop and recreate the scratch database so pgvector lands in public (drop extension vector cascade; create extension vector).`,
    );
  }
  const drizzleDir = join(SERVER_DIR, "drizzle");
  const journalPath = join(drizzleDir, "meta", "_journal.json");
  if (!existsSync(journalPath)) {
    throw new Error(`Drizzle journal not found at ${journalPath}`);
  }
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: Array<{ tag: string }>;
  };
  // Serialise with the shared advisory lock the migration runner uses so parallel runs do not race.
  for (const entry of journal.entries) {
    const file = join(drizzleDir, `${entry.tag}.sql`);
    const sql = readFileSync(file, "utf8");
    const statements = sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const raw of statements) {
      // The collapsed schema names `public` explicitly on its enum types; fold those into the
      // scratch schema so parallel runs never collide on the shared database's enum names.
      const statement = raw.replaceAll('"public".', `"${schema}".`);
      await sqlTag(`set search_path to "${schema}", public; ${statement}`);
    }
  }
}

export async function dropScratchSchema(
  databaseUrl: string,
  schema: string,
): Promise<void> {
  await makeSqlTag(
    databaseUrl,
    schema,
  )(`drop schema if exists "${schema}" cascade`);
}

export type LocalServerOptions = {
  /** The scratch database; must have pgvector available (see README). */
  testDatabaseUrl: string;
  /** Extra environment for the server child, merged over the harness defaults. */
  env?: Record<string, string>;
  /** A prebuilt server entry instead of `scripts/verify/server-preboot.ts`. */
  serverEntry?: string;
  /** Leave the scratch schema in place on stop, for a post-mortem. */
  keepSchema?: boolean;
  /** Progress lines for a CLI run; silent when absent. */
  log?: (line: string) => void;
};

/**
 * Rewrite the vendor hosts the catalogue pins (Gmail, Google OAuth, Twilio) to the mock in the
 * calling process's own `globalThis.fetch`. The server child gets the same rewrite from
 * `server-preboot.ts`; this is for a caller whose own calls would otherwise reach a real vendor.
 */
export function installMockFetchRewrites(mockUrl: string): void {
  const original = globalThis.fetch;
  const rewriteString = (url: string): string => {
    for (const pattern of VENDOR_HOSTS) {
      if (pattern.test(url)) return url.replace(pattern, mockUrl);
    }
    return url;
  };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === "string") return original(rewriteString(input), init);
    if (input instanceof URL) return original(rewriteString(input.href), init);
    if (input instanceof Request) {
      const next = rewriteString(input.url);
      if (next === input.url) return original(input, init);
      return original(new Request(next, input), init);
    }
    return original(input, init);
  }) as typeof fetch;
}

/**
 * Boot the mock providers and the real server against a fresh scratch schema.
 *
 * The server child is given only the explicit environment below — never the developer's `.env` —
 * so real vendor keys cannot reach the mocked server.
 */
export async function startLocalServer(
  options: LocalServerOptions,
): Promise<LocalServer> {
  const databaseUrl = options.testDatabaseUrl;
  const say = options.log ?? (() => {});
  const schema = `orbo_live_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  const keyEncryptionKey = randomBytes(32).toString("base64");
  const ttsApiKey = "mock-tts-key";
  const twilioSid = "AC_MOCK_ACCOUNT";
  const twilioToken = "mock-twilio-auth-token";
  const twilioFrom = "+15550000001";
  const browserSecret = "mock-browser-secret";
  const composioKey = "mock-composio-key";
  const mock = startMockProviders();
  const serverPort = 3101 + Math.floor(Math.random() * 400);
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  const wsUrl = `ws://127.0.0.1:${serverPort}`;

  const env: Record<string, string> = {
    // Everything the server reads; nothing inherited from the developer's .env except PATH-like vars.
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? process.env.USERPROFILE ?? "",
    TMP: process.env.TMP ?? process.env.TEMP ?? "",
    TEMP: process.env.TEMP ?? process.env.TMP ?? "",
    NODE_ENV: "development",
    PORT: String(serverPort),
    SERVER_PORT: String(serverPort),
    ORBO_SERVER_HOST: "127.0.0.1",
    DATABASE_URL: `${databaseUrl}${databaseUrl.includes("?") ? "&" : "?"}options=-c%20search_path%3D${schema}%2Cpublic`,
    KEY_ENCRYPTION_KEY: keyEncryptionKey,
    // Single-user dev sign-in is only honoured when NO OAuth provider is configured: a provider
    // always wins. The Google OAuth client is exercised by the config contract tests, not here.
    ORBO_PUBLIC_URL: serverUrl,
    TRUSTED_ORIGINS: "http://localhost:3010",
    ORBO_INTELLIGENCE_API_URL: mock.url,
    ORBO_INTELLIGENCE_GATEWAY_WS_URL: mock.url.replace(/^http/, "ws"),
    ORBO_INTELLIGENCE_API_KEY: "mock-intelligence-key",
    ORBO_SINGLE_USER: "true",
    OPENAI_API_KEY: "mock-openai-key",
    OPENAI_BASE_URL: `${mock.url}/v1`,
    ORBO_OPENAI_API: "chat",
    ORBO_TTS_API_KEY: ttsApiKey,
    ORBO_TTS_BASE_URL: `${mock.url}/v1`,
    ORBO_TTS_FORMAT: "mp3",
    VOICE_PROVIDER: "openai-realtime",
    VOICE_MODEL: "gpt-realtime",
    VOICE_API_KEY: "mock-voice-key",
    TWILIO_ACCOUNT_SID: twilioSid,
    TWILIO_AUTH_TOKEN: twilioToken,
    TWILIO_VOICE_FROM: twilioFrom,
    // The delivery provider block requires the full Twilio trio whenever one of its names is set.
    TWILIO_FROM_NUMBER: "+15550000002",
    TWILIO_VERIFY_SERVICE_SID: "VA_MOCK_VERIFY",
    COMPOSIO_API_KEY: composioKey,
    COMPOSIO_BASE_URL: mock.url,
    ORBO_BROWSER_URL: mock.url,
    ORBO_HARNESS_MOCK_URL: mock.url,
    BROWSER_SECRET: browserSecret,
    TENANT_PACKAGE_DIR: join(ROOT, "examples", "orbo"),
    ORBO_AGENT_STALL_TIMEOUT_MS: "60000",
    ...options.env,
  };

  say(`[live-harness] scratch schema ${schema} on ${databaseUrl}`);
  say(`[live-harness] mock providers at ${mock.url}`);
  say(`[live-harness] server at ${serverUrl}`);

  await migrateScratchSchema(databaseUrl, schema);

  let child: ChildProcess | undefined;
  let serverLog = "";
  const append = (chunk: Buffer) => {
    serverLog += chunk.toString("utf8");
    if (serverLog.length > 400_000) serverLog = serverLog.slice(-300_000);
    if (process.env.ORBO_HARNESS_DEBUG) process.stderr.write(chunk);
  };

  const startChild = (): Promise<void> => {
    const entry =
      options.serverEntry ?? join(import.meta.dir, "server-preboot.ts");
    const proc = spawn(process.execPath, ["run", entry], {
      cwd: SERVER_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child = proc;
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    return new Promise((resolveStart, rejectStart) => {
      const started = Date.now();
      let settled = false;
      const fail = (reason: string) => {
        if (settled) return;
        settled = true;
        rejectStart(
          new Error(
            `${reason}\n--- server log tail ---\n${serverLog.slice(-4000)}`,
          ),
        );
      };
      proc.on("exit", (code) => fail(`server exited early with code ${code}`));
      const timer = setInterval(async () => {
        if (settled) return;
        try {
          const response = await fetch(`${serverUrl}/health`, {
            signal: AbortSignal.timeout(2000),
          });
          if (response.ok) {
            settled = true;
            clearInterval(timer);
            resolveStart();
          } else if (Date.now() - started > 120_000) {
            fail(
              `/health answered ${response.status} after 120s: ${await response.text()}`,
            );
          }
        } catch {
          if (Date.now() - started > 120_000)
            fail("server did not answer /health within 120s");
        }
      }, 500);
    });
  };

  const stopChild = async (): Promise<void> => {
    const proc = child;
    if (!proc || proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    await new Promise<void>((resolveStop) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        resolveStop();
      }, 8000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolveStop();
      });
    });
  };

  try {
    await startChild();
  } catch (error) {
    await dropScratchSchema(databaseUrl, schema).catch(() => {});
    await mock.stop();
    throw error;
  }

  return {
    url: serverUrl,
    wsUrl,
    mock,
    schema,
    keyEncryptionKey,
    log: () => serverLog,
    async stop() {
      await stopChild();
      if (!options.keepSchema) {
        await dropScratchSchema(databaseUrl, schema).catch(() => {});
      }
      await mock.stop();
    },
  };
}
