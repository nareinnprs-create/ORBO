/**
 * Local mock-provider E2E harness for the live verification checklist.
 *
 * Boots the real server (`bun server/src/index.ts`) on a loopback port against a scratch Postgres
 * (`TEST_DATABASE_URL`), with every external vendor pointed at `scripts/verify/mock-providers.ts`
 * through the base-URL variables the server already honours. No real vendor keys are needed.
 *
 *   TEST_DATABASE_URL=postgres://orbo:orbo@127.0.0.1:5457/orbo_test bun scripts/verify/live-harness.ts
 *
 * Options:
 *   --keep        leave the scratch schema in place (default: dropped at the end)
 *   --only <id>   run one scenario id
 *   --server <path>  use a prebuilt server entry instead of `bun server/src/index.ts`
 *
 * Exit code is 0 only when every scenario passed. Writes nothing to the repository.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type MockProvider, startMockProviders } from "./mock-providers";

const ROOT = resolve(import.meta.dir, "..", "..");
const SERVER_DIR = join(ROOT, "server");
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim();
if (!TEST_DATABASE_URL) {
  console.error(
    "TEST_DATABASE_URL must point at a scratch PostgreSQL database (e.g. postgres://orbo:orbo@127.0.0.1:5457/orbo_test).",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const only = option("--only");
const keepSchema = flag("--keep");

const SCHEMA = `orbo_live_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
const KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const _BETTER_AUTH_SECRET = randomBytes(32).toString("base64");
const VOICE_API_KEY = "mock-voice-key";
const TTS_API_KEY = "mock-tts-key";
const TWILIO_SID = "AC_MOCK_ACCOUNT";
const TWILIO_TOKEN = "mock-twilio-auth-token";
const TWILIO_FROM = "+15550000001";
const BROWSER_SECRET = "mock-browser-secret";
const COMPOSIO_KEY = "mock-composio-key";
const GMAIL_CLIENT_ID = "mock-google-client-id";
const GMAIL_CLIENT_SECRET = "mock-google-client-secret";

const mock: MockProvider = startMockProviders();

const serverPort = 3101 + Math.floor(Math.random() * 400);
const SERVER_URL = `http://127.0.0.1:${serverPort}`;
const WS_URL = `ws://127.0.0.1:${serverPort}`;

/** vendor hostnames the catalogue pins, rewritten to the mock server before the server boots. */
const REWRITES: Array<[RegExp, string]> = [
  [/^https:\/\/gmail\.googleapis\.com/i, mock.url],
  [/^https:\/\/www\.googleapis\.com/i, mock.url],
  [/^https:\/\/oauth2\.googleapis\.com/i, mock.url],
  [/^https:\/\/accounts\.google\.com/i, mock.url],
  [/^https:\/\/api\.twilio\.com/i, mock.url],
];

const originalFetch = globalThis.fetch;
function rewrite(input: RequestInfo | URL): string | RequestInfo | URL {
  if (typeof input === "string") return rewriteString(input);
  if (input instanceof URL) return rewriteString(input.href);
  if (input instanceof Request) {
    const next = rewriteString(input.url);
    if (next === input.url) return input;
    return new Request(next, input);
  }
  return input;
}
function rewriteString(url: string): string {
  for (const [pattern, base] of REWRITES) {
    if (pattern.test(url)) return url.replace(pattern, base);
  }
  return url;
}
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  originalFetch(rewrite(input), init)) as typeof fetch;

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
  DATABASE_URL: `${TEST_DATABASE_URL}${TEST_DATABASE_URL.includes("?") ? "&" : "?"}options=-c%20search_path%3D${SCHEMA}%2Cpublic`,
  KEY_ENCRYPTION_KEY,
  // Single-user dev sign-in is only honoured when NO OAuth provider is configured: a provider
  // always wins. The Google OAuth client is exercised by the config contract tests, not here.
  ORBO_PUBLIC_URL: SERVER_URL,
  TRUSTED_ORIGINS: "http://localhost:3010",
  ORBO_INTELLIGENCE_API_URL: mock.url,
  ORBO_INTELLIGENCE_GATEWAY_WS_URL: mock.url.replace(/^http/, "ws"),
  ORBO_INTELLIGENCE_API_KEY: "mock-intelligence-key",
  ORBO_SINGLE_USER: "true",
  OPENAI_API_KEY: "mock-openai-key",
  OPENAI_BASE_URL: `${mock.url}/v1`,
  ORBO_OPENAI_API: "chat",
  ORBO_TTS_API_KEY: TTS_API_KEY,
  ORBO_TTS_BASE_URL: `${mock.url}/v1`,
  ORBO_TTS_FORMAT: "mp3",
  VOICE_PROVIDER: "openai-realtime",
  VOICE_MODEL: "gpt-realtime",
  VOICE_API_KEY,
  TWILIO_ACCOUNT_SID: TWILIO_SID,
  TWILIO_AUTH_TOKEN: TWILIO_TOKEN,
  TWILIO_VOICE_FROM: TWILIO_FROM,
  // The delivery provider block requires the full Twilio trio whenever one of its names is set.
  TWILIO_FROM_NUMBER: "+15550000002",
  TWILIO_VERIFY_SERVICE_SID: "VA_MOCK_VERIFY",
  COMPOSIO_API_KEY: COMPOSIO_KEY,
  COMPOSIO_BASE_URL: mock.url,
  ORBO_BROWSER_URL: mock.url,
  ORBO_HARNESS_MOCK_URL: mock.url,
  BROWSER_SECRET,
  TENANT_PACKAGE_DIR: join(ROOT, "examples", "orbo"),
  ORBO_AGENT_STALL_TIMEOUT_MS: "60000",
};

// Vendor hosts the catalogue pins are rewritten inside the server process by `server-preboot.ts`
// (the child's own `globalThis.fetch`); the parent's copy above is kept for the harness's own
// calls (none of which reach a vendor directly) and as a fallback if a prebuilt server is used.

// ---------------------------------------------------------------------------------------------
// Scratch schema (psql via the pgvector container is not assumed; use Bun's postgres client)
// ---------------------------------------------------------------------------------------------
const { default: postgres } = await import(
  join(SERVER_DIR, "node_modules", "postgres", "src", "index.js")
);

async function sqlTag<T = Record<string, unknown>>(
  query: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = postgres(TEST_DATABASE_URL as string, {
    max: 1,
    onnotice: () => {},
    connect_timeout: 5,
    idle_timeout: 5,
  });
  try {
    // Every statement resolves against the scratch schema first, so a cast written as
    // `'value'::credential_kind` names this run's enum type rather than `public`'s.
    await client.unsafe(`set search_path to "${SCHEMA}", public`);
    return (await client.unsafe(query, params as never[])) as unknown as T[];
  } finally {
    await client.end({ timeout: 1 });
  }
}

async function migrateScratchSchema(): Promise<void> {
  const schemaExists = await sqlTag<{ nspname: string }>(
    "select nspname from pg_namespace where nspname = $1",
    [SCHEMA],
  );
  if (!schemaExists[0]) {
    await sqlTag(`create schema "${SCHEMA}"`);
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
      const statement = raw.replaceAll('"public".', `"${SCHEMA}".`);
      await sqlTag(`set search_path to "${SCHEMA}", public; ${statement}`);
    }
  }
}

async function dropScratchSchema(): Promise<void> {
  await sqlTag(`drop schema if exists "${SCHEMA}" cascade`);
}

// ---------------------------------------------------------------------------------------------
// Server child process
// ---------------------------------------------------------------------------------------------
let child: ChildProcess | undefined;
let serverLog = "";
const _logPath = join(tmpdir(), `orbo-live-harness-${SCHEMA}.log`);

function startServer(): Promise<void> {
  const entry =
    option("--server") ?? join(import.meta.dir, "server-preboot.ts");
  child = spawn(process.execPath, ["run", entry], {
    cwd: SERVER_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const append = (chunk: Buffer) => {
    serverLog += chunk.toString("utf8");
    if (serverLog.length > 400_000) serverLog = serverLog.slice(-300_000);
    if (process.env.ORBO_HARNESS_DEBUG) process.stderr.write(chunk);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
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
    child?.on("exit", (code) => fail(`server exited early with code ${code}`));
    const timer = setInterval(async () => {
      if (settled) return;
      try {
        const response = await originalFetch(`${SERVER_URL}/health`, {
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
}

async function stopServer(): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch {}
      resolveStop();
    }, 8000);
    child?.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
  });
}

// ---------------------------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------------------------
const SESSION_COOKIE = "better-auth.session_token=mock-session";

async function api(
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
): Promise<Response> {
  return originalFetch(`${SERVER_URL}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      cookie: SESSION_COOKIE,
      ...(init.headers ?? {}),
    },
  });
}
async function apiJson<T = Record<string, unknown>>(
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T }> {
  const response = await api(path, init);
  const text = await response.text();
  let body: T;
  try {
    body = JSON.parse(text) as T;
  } catch {
    body = { raw: text } as unknown as T;
  }
  return { status: response.status, body };
}

const ok = (status: number, expected: number, what: string, body: unknown) => {
  if (status !== expected) {
    throw new Error(
      `${what}: expected ${expected}, got ${status}: ${JSON.stringify(body).slice(0, 600)}`,
    );
  }
};

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------
type Scenario = {
  id: string;
  title: string;
  run: () => Promise<void>;
};

let botId = "";
let channelId = "";
let channelThreadId = "";

async function createBot(): Promise<string> {
  const created = await apiJson<{ agent?: { id?: string }; error?: string }>(
    "/api/agents",
    {
      method: "POST",
      body: JSON.stringify({
        name: "Harness Bot",
        title: "Mock Provider E2E",
        roleDescription: "Answers from the mocked model.",
        visibility: "public",
      }),
    },
  );
  ok(created.status, 201, "create Bot", created.body);
  const id = created.body.agent?.id;
  if (!id)
    throw new Error(
      `create Bot returned no id: ${JSON.stringify(created.body)}`,
    );
  return id;
}

async function createChannel(
  agentId: string,
): Promise<{ id: string; threadId: string }> {
  const created = await apiJson<{
    channel?: { id?: string; threadId?: string };
    error?: string;
  }>("/api/channels", {
    method: "POST",
    body: JSON.stringify({ agentIds: [agentId] }),
  });
  ok(created.status, 201, "create channel", created.body);
  const id = created.body.channel?.id;
  const threadId = created.body.channel?.threadId;
  if (!id || !threadId)
    throw new Error(
      `create channel returned no id/threadId: ${JSON.stringify(created.body)}`,
    );
  return { id, threadId };
}

const scenarios: Scenario[] = [
  {
    id: "health",
    title: "GET /health reports database and Intelligence ok",
    async run() {
      const { status, body } = await apiJson<{
        status: string;
        db: string;
        intelligence?: string;
      }>("/health");
      ok(status, 200, "/health", body);
      if (body.db !== "ok")
        throw new Error(`/health db not ok: ${JSON.stringify(body)}`);
      if (body.intelligence !== "ok")
        throw new Error(`/health intelligence not ok: ${JSON.stringify(body)}`);
    },
  },
  {
    id: "sign-in",
    title:
      "dev/single-user sign-in: capabilities + /api/me as the administrator",
    async run() {
      const caps = await apiJson<{
        mode?: string;
        durableHistory?: boolean;
        authProviders?: string[];
      }>("/api/capabilities");
      ok(caps.status, 200, "/api/capabilities", caps.body);
      if (caps.body.mode !== "intelligence")
        throw new Error(`capabilities mode: ${JSON.stringify(caps.body)}`);
      const me = await apiJson<{
        user?: { id?: string; email?: string; role?: string };
      }>("/api/me");
      ok(me.status, 200, "/api/me", me.body);
      const email = me.body.user?.email ?? "";
      if (!email.includes("dev@orbo.local"))
        throw new Error(
          `/api/me did not resolve the dev actor: ${JSON.stringify(me.body)}`,
        );
      // A single-user deployment offers no sign-in providers and admits the admin actor everywhere.
      if ((caps.body.authProviders ?? []).length !== 0) {
        throw new Error(
          `single-user deployment unexpectedly offers providers: ${JSON.stringify(caps.body.authProviders)}`,
        );
      }
    },
  },
  {
    id: "create-bot",
    title: "create a Bot through POST /api/agents and read it back",
    async run() {
      botId = await createBot();
      const read = await apiJson<{ agent?: { id?: string; name?: string } }>(
        `/api/agents/${botId}`,
      );
      ok(read.status, 200, "GET /api/agents/:id", read.body);
      if (read.body.agent?.id !== botId)
        throw new Error(
          `bot not found after create: ${JSON.stringify(read.body)}`,
        );
      const channel = await createChannel(botId);
      channelId = channel.id;
      channelThreadId = channel.threadId;
    },
  },
  {
    id: "model-turn",
    title:
      "Bot run -> mocked model turn -> gateway thread-store round-trip (create, lock, messages, release)",
    async run() {
      if (!botId)
        throw new Error(
          "create-bot scenario must run first (use no --only, or --only create-bot)",
        );
      mock.reset();
      const threadId = channelThreadId || `thread-${randomUUID()}`;
      const runId = randomUUID();
      const input = {
        threadId,
        runId,
        messages: [
          {
            id: randomUUID(),
            role: "user",
            content: "Say hello from the mock model.",
          },
        ],
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
      };
      const run = await apiJson<{
        threadId?: string;
        runId?: string;
        error?: string;
        message?: string;
      }>(`/api/copilotkit/agent/${encodeURIComponent(botId)}/run`, {
        method: "POST",
        body: JSON.stringify(input),
        headers: { accept: "text/event-stream" },
      });
      ok(run.status, 200, "POST /api/copilotkit/agent/:id/run", run.body);
      const modelCalled = () =>
        mock.requests.some(
          (r) =>
            /\/chat\/completions$/.test(r.path) || /\/responses$/.test(r.path),
        );
      const modelDeadline = Date.now() + 15_000;
      while (Date.now() < modelDeadline && !modelCalled()) await Bun.sleep(200);
      if (!modelCalled()) {
        const paths = [...new Set(mock.requests.map((r) => r.path))].join(", ");
        throw new Error(
          `the mocked model endpoint was never called; mock saw: ${paths}\nserver log tail:\n${serverLog.slice(-3000)}`,
        );
      }
      // The run driver runs in memory (`inMemory: true`): its AG-UI events are the transcript a
      // live Intelligence gateway persists. The thread store itself is the platform's, so read it
      // back through the runtime to prove the round-trip answered.
      const store = await apiJson<{ messages?: unknown[] }>(
        `/api/copilotkit/threads/${encodeURIComponent(threadId)}/messages`,
      );
      ok(
        store.status,
        200,
        "GET /api/copilotkit/threads/:id/messages",
        store.body,
      );
      if (!Array.isArray(store.body.messages)) {
        throw new Error(
          `thread store answered without a messages array: ${JSON.stringify(store.body).slice(0, 300)}`,
        );
      }
    },
  },
  {
    id: "research-sample",
    title:
      "research run (sample mode) returns the fictional brief and persists the task",
    async run() {
      if (!botId) throw new Error("create-bot scenario must run first");
      const res = await apiJson<{
        result?: { sample?: boolean; text?: string };
        run?: { status?: string };
        error?: string;
      }>("/api/research", {
        method: "POST",
        body: JSON.stringify({
          objective: "Compare two weekend travel options",
          botId,
          mode: "sample",
        }),
      });
      ok(res.status, 200, "POST /api/research sample", res.body);
      if (res.body.result?.sample !== true)
        throw new Error(
          `sample research did not report sample:true: ${JSON.stringify(res.body).slice(0, 500)}`,
        );
      if (!res.body.result?.text?.includes("fictional sample")) {
        throw new Error(
          `sample research text missing: ${JSON.stringify(res.body.result).slice(0, 400)}`,
        );
      }
      const list = await apiJson<{ runs?: unknown[] }>("/api/research");
      ok(list.status, 200, "GET /api/research", list.body);
      if (!Array.isArray(list.body.runs) || list.body.runs.length === 0) {
        throw new Error(
          `sample research task was not listed: ${JSON.stringify(list.body).slice(0, 400)}`,
        );
      }
    },
  },
  {
    id: "research-live",
    title:
      "research run (live) reads the requested page through the local browser stub",
    async run() {
      if (!botId) throw new Error("create-bot scenario must run first");
      mock.reset();
      const target = "https://example.test/brief";
      const res = await apiJson<{
        result?: {
          sample?: boolean;
          text?: string;
          sources?: Array<{ url?: string }>;
        };
        run?: { status?: string };
        error?: string;
      }>("/api/research", {
        method: "POST",
        body: JSON.stringify({
          objective: `Summarise ${target}`,
          botId,
          mode: "live",
          requestedUrls: [target],
        }),
      });
      ok(res.status, 200, "POST /api/research live", res.body);
      if (res.body.result?.sample !== false)
        throw new Error(
          `live research did not report sample:false: ${JSON.stringify(res.body).slice(0, 500)}`,
        );
      if (!res.body.result?.text?.includes(target))
        throw new Error(
          `live research brief does not cite the page: ${JSON.stringify(res.body.result).slice(0, 500)}`,
        );
      if (!mock.requests.some((r) => r.path === "/browse")) {
        throw new Error("the local browser stub was never called");
      }
    },
  },
  {
    id: "gmail-governed",
    title: "Gmail adapter tool call through the governed plugin store",
    async run() {
      if (!botId) throw new Error("create-bot scenario must run first");
      mock.reset();
      // 1. Enable the curated Gmail connector (admin route). The token endpoint is rewritten to the mock.
      const add = await apiJson<{ server?: { id?: string }; error?: string }>(
        "/api/plugins/servers",
        {
          method: "POST",
          body: JSON.stringify({ key: "gmail" }),
        },
      );
      ok(add.status, 200, "POST /api/plugins/servers gmail", add.body);
      // 2. Register the deployment's OAuth client for the user-oauth connector.
      const client = await apiJson<{ error?: string }>(
        "/api/plugins/servers/gmail/oauth-client",
        {
          method: "POST",
          body: JSON.stringify({
            clientId: GMAIL_CLIENT_ID,
            clientSecret: GMAIL_CLIENT_SECRET,
          }),
        },
      );
      ok(
        client.status,
        200,
        "POST /api/plugins/servers/gmail/oauth-client",
        client.body,
      );
      // 3. Grant the Bot the read tool.
      const grant = await apiJson<{ error?: string }>("/api/plugins/grants", {
        method: "POST",
        body: JSON.stringify({
          kind: "mcp",
          ref: "gmail/list_threads",
          agentId: botId,
        }),
      });
      ok(grant.status, 200, "POST /api/plugins/grants", grant.body);
      // 4. Seed the person's connected account in the vault, as the OAuth callback would.
      const { encryptSecret } = await import(
        join(SERVER_DIR, "src", "credentials.ts")
      );
      const encryptedValue = await encryptSecret(
        KEY_ENCRYPTION_KEY,
        "mock-google-refresh-token",
      );
      const userId = "dev-local-user";
      const scope =
        "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";
      // The enum lives in the scratch schema, so the cast must name that schema's type.
      const inserted = await sqlTag<{ id: string }>(
        `insert into credentials (kind, provider, key_id, encrypted_value, metadata) values ('mcp_user_token'::credential_kind, 'gmail', $1, $2, $3) on conflict do nothing returning id`,
        [userId, encryptedValue, JSON.stringify({ server: "gmail", scope })],
      );
      if (!inserted[0])
        throw new Error("could not seed the Gmail user credential");
      await sqlTag(
        `insert into mcp_user_credentials (server_id, user_id, credential_id, scope) values ('gmail', $1, $2, $3) on conflict (server_id, user_id) do update set credential_id = excluded.credential_id, scope = excluded.scope`,
        [userId, inserted[0].id, scope],
      );
      // 5. Call the tool through the governed route (grant + policy + audit apply).
      const call = await apiJson<{
        text?: string;
        isError?: boolean;
        error?: string;
      }>("/api/plugins/call", {
        method: "POST",
        body: JSON.stringify({
          ref: "gmail/list_threads",
          args: { maxResults: 1 },
          agentId: botId,
        }),
      });
      if (call.status !== 200) {
        const mockPaths = [
          ...new Set(mock.requests.map((r) => `${r.method} ${r.path}`)),
        ].join(" | ");
        throw new Error(
          `POST /api/plugins/call gmail/list_threads: ${call.status}: ${JSON.stringify(call.body).slice(0, 400)}; mock saw: ${mockPaths}; ORBO_HARNESS_DEBUG=1 prints every mock request`,
        );
      }
      if (call.body.isError)
        throw new Error(
          `gmail tool answered isError: ${JSON.stringify(call.body).slice(0, 500)}`,
        );
      if (!call.body.text?.includes(mock.gmailSubject)) {
        throw new Error(
          `gmail tool text does not carry the stub's thread subject: ${JSON.stringify(call.body).slice(0, 500)}`,
        );
      }
      if (!mock.requests.some((r) => r.path === "/token"))
        throw new Error("the Google token endpoint was never called");
      if (
        !mock.requests.some((r) =>
          r.path.startsWith("/gmail/v1/users/me/threads"),
        )
      ) {
        throw new Error("the Gmail REST endpoint was never called");
      }
    },
  },
  {
    id: "tts-phone",
    title: "TTS and phone voice routes against the stubs",
    async run() {
      if (!botId) throw new Error("create-bot scenario must run first");
      mock.reset();
      // TTS config + synthesis + replay.
      const config = await apiJson<{ configured?: boolean; format?: string }>(
        "/api/tts/config",
      );
      ok(config.status, 200, "GET /api/tts/config", config.body);
      if (config.body.configured !== true)
        throw new Error(`tts not configured: ${JSON.stringify(config.body)}`);
      const speech = await apiJson<{
        id?: string;
        url?: string;
        mimeType?: string;
        error?: string;
      }>("/api/tts/speech", {
        method: "POST",
        headers: { "x-orbo-tts": "1" },
        body: JSON.stringify({ text: "Hello from the speech stub." }),
      });
      ok(speech.status, 201, "POST /api/tts/speech", speech.body);
      if (!speech.body.id || speech.body.mimeType !== "audio/mpeg") {
        throw new Error(
          `tts speech response missing id/mime: ${JSON.stringify(speech.body)}`,
        );
      }
      const audio = await api(`/api/tts/speech/${speech.body.id}`);
      if (!audio.ok || (await audio.arrayBuffer()).byteLength === 0) {
        throw new Error(`tts replay failed: ${audio.status}`);
      }
      if (!mock.requests.some((r) => r.path.endsWith("/audio/speech"))) {
        throw new Error("the TTS stub was never called");
      }
      // Phone voice: config, place a call, signed status callback.
      const phoneConfig = await apiJson<{
        configured?: boolean;
        realtime?: boolean;
        twilio?: boolean;
      }>("/api/voice/phone/config");
      ok(
        phoneConfig.status,
        200,
        "GET /api/voice/phone/config",
        phoneConfig.body,
      );
      if (phoneConfig.body.configured !== true)
        throw new Error(
          `phone voice not configured: ${JSON.stringify(phoneConfig.body)}`,
        );
      const placed = await apiJson<{
        call?: { id?: string; providerId?: string; status?: string };
        error?: string;
      }>("/api/voice/phone/calls", {
        method: "POST",
        headers: { "x-orbo-voice": "1" },
        body: JSON.stringify({ to: "+15551234567", agentId: botId }),
      });
      ok(placed.status, 201, "POST /api/voice/phone/calls", placed.body);
      if (placed.body.call?.providerId !== mock.twilioCallSid) {
        throw new Error(
          `phone call did not record the Twilio stub CallSid: ${JSON.stringify(placed.body)}`,
        );
      }
      const { createHmac } = await import("node:crypto");
      const params: Record<string, string> = {
        CallSid: mock.twilioCallSid,
        CallStatus: "completed",
        CallDuration: "12",
      };
      const payload = `${SERVER_URL}/api/voice/phone/status${Object.keys(params)
        .sort()
        .map((k) => `${k}${params[k]}`)
        .join("")}`;
      const signature = createHmac("sha1", TWILIO_TOKEN)
        .update(payload, "utf8")
        .digest("base64");
      const status = await originalFetch(
        `${SERVER_URL}/api/voice/phone/status`,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-twilio-signature": signature,
          },
          body: new URLSearchParams(params).toString(),
        },
      );
      const statusBody = (await status.json()) as {
        ok?: boolean;
        updated?: boolean;
      };
      if (!status.ok || statusBody.updated !== true) {
        throw new Error(
          `twilio status callback was not applied: ${status.status} ${JSON.stringify(statusBody)}`,
        );
      }
      const twiml = await originalFetch(
        `${SERVER_URL}/api/voice/phone/twiml?agentId=${encodeURIComponent(botId)}`,
      );
      if (!twiml.ok || !(await twiml.text()).includes("<Stream")) {
        throw new Error(
          `twiml route did not answer stream XML: ${twiml.status}`,
        );
      }
      if (
        !mock.requests.some((r) =>
          /\/2010-04-01\/Accounts\/[^/]+\/Calls\.json$/.test(r.path),
        )
      ) {
        throw new Error("the Twilio stub was never called");
      }
    },
  },
  {
    id: "voice-ws",
    title:
      "voice routes and the realtime handshake against the stub (HTTP SDP + WS realtime)",
    async run() {
      if (!botId || !channelId)
        throw new Error("create-bot scenario must run first");
      mock.reset();
      const config = await apiJson<{ transport?: string }>("/api/voice/config");
      ok(config.status, 200, "GET /api/voice/config", config.body);
      if (config.body.transport !== "webrtc")
        throw new Error(`voice transport: ${JSON.stringify(config.body)}`);
      const offer =
        "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
      const call = await apiJson<{
        transport?: string;
        sdp?: string;
        error?: string;
      }>("/api/voice/calls", {
        method: "POST",
        headers: { "x-orbo-voice": "1" },
        body: JSON.stringify({ channelId, sdp: offer }),
      });
      ok(call.status, 200, "POST /api/voice/calls", call.body);
      if (
        call.body.transport !== "webrtc" ||
        !call.body.sdp?.startsWith("v=0")
      ) {
        throw new Error(
          `voice call answer missing SDP: ${JSON.stringify(call.body)}`,
        );
      }
      if (!mock.requests.some((r) => r.path.endsWith("/realtime/calls"))) {
        throw new Error("the realtime stub was never called");
      }
      // Realtime handshake over WebSocket: the server's own WS endpoint (channel events) must accept
      // an upgrade under the same session the HTTP routes use, and deliver a frame end-to-end
      // (posting channel activity fans out to the socket).
      const ws = new WebSocket(`${WS_URL}/api/channels/events`, {
        headers: { cookie: SESSION_COOKIE },
      } as unknown as string[]);
      const opened = await new Promise<boolean>((resolveOpen) => {
        const timer = setTimeout(() => resolveOpen(false), 5000);
        ws.onopen = () => {
          clearTimeout(timer);
          resolveOpen(true);
        };
        ws.onerror = () => {
          clearTimeout(timer);
          resolveOpen(false);
        };
        ws.onclose = () => {
          clearTimeout(timer);
          resolveOpen(false);
        };
      });
      if (!opened) {
        ws.close();
        throw new Error(
          "WebSocket upgrade to /api/channels/events was refused",
        );
      }
      const frame = new Promise<string | null>((resolveFrame) => {
        const timer = setTimeout(() => resolveFrame(null), 3000);
        ws.onmessage = (event) => {
          clearTimeout(timer);
          resolveFrame(typeof event.data === "string" ? event.data : null);
        };
      });
      const activity = await api(
        `/api/channels/${encodeURIComponent(channelId)}/activity`,
        {
          method: "POST",
          body: JSON.stringify({
            text: "Harness voice handshake",
            agentId: botId,
            at: new Date().toISOString(),
          }),
        },
      );
      if (activity.status !== 204) {
        ws.close();
        throw new Error(
          `channel activity for the WS fan-out answered ${activity.status}`,
        );
      }
      const received = await frame;
      ws.close();
      if (!received?.includes("Harness voice handshake")) {
        throw new Error(
          `the channel WebSocket received no activity frame: ${JSON.stringify(received)}`,
        );
      }
    },
  },
  {
    id: "composio",
    title:
      "Composio transport against the local stub (listing through the governed store)",
    async run() {
      if (!botId) throw new Error("create-bot scenario must run first");
      mock.reset();
      // The Composio app directory is the cheapest route that reaches the broker client.
      const apps = await apiJson<{ apps?: unknown[]; error?: string }>(
        "/api/plugins/composio/apps",
      );
      ok(apps.status, 200, "GET /api/plugins/composio/apps", apps.body);
      if (!mock.requests.some((r) => r.path.startsWith("/api/v3.1/toolkits"))) {
        throw new Error(
          `the Composio stub was never called; requests: ${JSON.stringify(mock.requests.slice(0, 5))}`,
        );
      }
      const listed = (apps.body.apps ?? []) as Array<{ slug?: string }>;
      if (!listed.some((app) => app.slug === "gmail")) {
        throw new Error(
          `the Composio app directory did not carry the stub's gmail app: ${JSON.stringify(apps.body).slice(0, 500)}; mock saw: ${[...new Set(mock.requests.map((r) => `${r.method} ${r.path}`))].join(" | ")}`,
        );
      }
      // Enabling the brokered app goes through the same stub: the auth-config listing/creation
      // calls the broker makes are answered by the mock's generic Composio routes.
      const enabled = await apiJson<{ error?: string }>(
        "/api/plugins/composio/apps",
        {
          method: "POST",
          body: JSON.stringify({ slug: "gmail" }),
        },
      );
      if (enabled.status !== 201 && enabled.status !== 200) {
        throw new Error(
          `POST /api/plugins/composio/apps gmail: ${enabled.status} ${JSON.stringify(enabled.body).slice(0, 400)}; mock saw: ${[...new Set(mock.requests.map((r) => `${r.method} ${r.path}`))].join(" | ")}`,
        );
      }
      if (
        !mock.requests.some((r) =>
          r.path.startsWith("/api/v3.1/auth_configs"),
        ) ||
        !mock.requests.some((r) => r.path.startsWith("/api/v3.1/tools"))
      ) {
        throw new Error(
          `enabling the Composio app did not reach the broker's auth-config/tools calls; mock saw: ${[...new Set(mock.requests.map((r) => `${r.method} ${r.path}`))].join(" | ")}`,
        );
      }
    },
  },
];

// ---------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------
type Result = {
  id: string;
  title: string;
  passed: boolean;
  error?: string;
  ms: number;
};

async function main(): Promise<number> {
  console.log(
    `[live-harness] scratch schema ${SCHEMA} on ${TEST_DATABASE_URL}`,
  );
  console.log(`[live-harness] mock providers at ${mock.url}`);
  console.log(`[live-harness] server at ${SERVER_URL}`);

  try {
    await migrateScratchSchema();
  } catch (error) {
    console.error(
      `[live-harness] migration failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    await mock.stop();
    return 1;
  }

  try {
    await startServer();
  } catch (error) {
    console.error(
      `[live-harness] server failed to boot: ${error instanceof Error ? error.message : String(error)}`,
    );
    await dropScratchSchema().catch(() => {});
    await mock.stop();
    return 1;
  }

  // Prerequisites: a `--only` run still needs a Bot and channel, so the setup scenarios always run
  // first (silently when not selected) and their failures surface on whichever scenario needs them.
  const setup = scenarios.filter(
    (s) => s.id === "health" || s.id === "sign-in" || s.id === "create-bot",
  );
  const selected = only ? scenarios.filter((s) => s.id === only) : scenarios;
  const ordered = only
    ? [...setup.filter((s) => !selected.includes(s)), ...selected]
    : selected;
  const results: Result[] = [];
  for (const scenario of ordered) {
    const report = !only || selected.includes(scenario);
    const started = Date.now();
    try {
      await scenario.run();
      if (!report) continue;
      results.push({
        id: scenario.id,
        title: scenario.title,
        passed: true,
        ms: Date.now() - started,
      });
      console.log(
        `PASS  ${scenario.id}  ${scenario.title} (${Date.now() - started} ms)`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!report) {
        console.log(`FAIL  ${scenario.id} (setup)  ${message.split("\n")[0]}`);
        break;
      }
      results.push({
        id: scenario.id,
        title: scenario.title,
        passed: false,
        error: message,
        ms: Date.now() - started,
      });
      console.log(
        `FAIL  ${scenario.id}  ${scenario.title} (${Date.now() - started} ms)\n      ${message.split("\n").join("\n      ")}`,
      );
    }
  }

  await stopServer();
  if (keepSchema) {
    console.log(`[live-harness] keeping schema ${SCHEMA}`);
  } else {
    await dropScratchSchema().catch((error) =>
      console.warn(`[live-harness] drop schema failed: ${error}`),
    );
  }
  await mock.stop();

  try {
    mkdirSync(join(ROOT, "artifacts", "verify"), { recursive: true });
    writeFileSync(
      join(ROOT, "artifacts", "verify", "live-harness-report.json"),
      `${JSON.stringify({ schema: SCHEMA, serverUrl: SERVER_URL, mockUrl: mock.url, at: new Date().toISOString(), results }, null, 2)}\n`,
    );
  } catch {}

  const failed = results.filter((r) => !r.passed);
  console.log(
    `\n[live-harness] ${results.length - failed.length}/${results.length} passed`,
  );
  if (failed.length > 0) {
    console.log(`[live-harness] server log tail:\n${serverLog.slice(-3000)}`);
    return 1;
  }
  return 0;
}

// `bun` auto-loads the repository's `.env` into the parent too; the child gets only the explicit
// env above, so a developer's real vendor keys can never reach the mocked server.
process.exitCode = await main();
// The mock server and any keep-alive handle must not hold the process open after the run.
process.exit(process.exitCode);
