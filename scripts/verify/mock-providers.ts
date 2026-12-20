/**
 * Local mock vendors for the live-verification harness.
 *
 * One loopback Bun server plays every external endpoint the server reads from env: the
 * Intelligence gateway (thread store, entitlements, learning), the OpenAI-compatible model and
 * speech endpoints, the Google OAuth/Gmail endpoints, the browser worker, Twilio and the Composio
 * API. The server under test points at it through the base-URL variables the real code already
 * honours (ORBO_INTELLIGENCE_API_URL, OPENAI_BASE_URL, ORBO_TTS_BASE_URL, ORBO_BROWSER_URL,
 * COMPOSIO_BASE_URL) and through a fetch rewrite for the vendors whose host is pinned in the
 * catalogue (Google, Twilio), installed by `installMockFetch` in live-harness.ts.
 *
 * State lives in memory; `requests` records every call so a scenario can assert the vendor was
 * actually reached.
 */
export type RecordedRequest = {
  method: string;
  path: string;
  body?: string;
};

export type MockProvider = {
  url: string;
  port: number;
  requests: RecordedRequest[];
  /** The assistant text the chat-completions stub returns. */
  modelReply: string;
  /** The speech bytes the TTS stub returns. */
  speechBytes: Uint8Array;
  /** Gmail thread subject the stub serves. */
  gmailSubject: string;
  /** CallSid the Twilio stub answers a placed call with. */
  twilioCallSid: string;
  /** Composio action the stub lists for a toolkit. */
  composioAction: string;
  /** Whether the Composio stub is enabled (false makes the boot path skip it). */
  composioEnabled: boolean;
  reset(): void;
  stop(): Promise<void>;
};

type ThreadRow = {
  id: string;
  userId: string;
  agentId: string;
  name?: string;
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
};

type MessageRow = {
  id: string;
  role: string;
  content: unknown;
  [key: string]: unknown;
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

export function startMockProviders(): MockProvider {
  const threads = new Map<string, ThreadRow>();
  const messages = new Map<string, MessageRow[]>();
  const locks = new Map<string, { runId: string; token: string }>();
  const drafts = new Map<
    string,
    { id: string; threadId: string; raw: string }
  >();
  const requests: RecordedRequest[] = [];

  const provider: MockProvider = {
    url: "",
    port: 0,
    requests,
    modelReply: "Mock reply from the local model stub.",
    speechBytes: new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00]),
    gmailSubject: "Mock Gmail thread subject",
    twilioCallSid: "CA_MOCK_CALL_1",
    composioAction: "MOCK_ACTION",
    composioEnabled: true,
    reset() {
      threads.clear();
      messages.clear();
      locks.clear();
      drafts.clear();
      requests.length = 0;
    },
    async stop() {
      server.stop(true);
    },
  };

  const threadOf = (id: string) => threads.get(id);

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, _srv) {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();
      const bodyText = ["GET", "HEAD"].includes(method)
        ? undefined
        : await request.text().catch(() => "");
      requests.push({ method, path: path + url.search, body: bodyText });
      if (process.env.ORBO_HARNESS_DEBUG) {
        console.error(`[mock] ${method} ${path}${url.search}`);
      }
      let body: Record<string, unknown> = {};
      if (bodyText) {
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }

      // --- Intelligence gateway -------------------------------------------------------------
      if (method === "GET" && path === "/") return json({ ok: true });
      if (method === "GET" && path === "/api/entitlements/runtime") {
        return json({
          status: "ready",
          entitlement: {
            active: true,
            source: "mock",
            features: {},
            limits: {},
          },
        });
      }
      if (method === "GET" && path === "/api/inspector/metadata") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path === "/api/inspector/learning") {
        return json({
          schemaVersion: 1,
          projectKey: "mock",
          snapshotVersion: "1",
          webAppOrigin: "http://localhost:3010",
          configuration: { state: "not_configured" },
          pendingThreadCount: 0,
          pendingCandidateCount: 0,
          run: {
            hasActiveRun: false,
            hasEverSucceeded: false,
            latest: null,
          },
          skillsPage: { items: [], total: 0, page: 1, pageSize: 20 },
          insightsPage: { items: [], total: 0, page: 1, pageSize: 20 },
          links: { learning: "", candidates: null, runs: null },
        });
      }
      if (method === "GET" && path === "/api/threads") {
        const userId = url.searchParams.get("userId") ?? "";
        const agentId = url.searchParams.get("agentId") ?? "";
        const list = [...threads.values()].filter(
          (t) => t.userId === userId && t.agentId === agentId,
        );
        return json({ threads: list, nextCursor: null });
      }
      if (method === "POST" && path === "/api/threads") {
        const id = String(body.threadId ?? "");
        if (!id) return json({ error: "threadId required" }, 400);
        if (threads.has(id)) return json({ error: "exists" }, 409);
        const now = new Date().toISOString();
        const thread: ThreadRow = {
          id,
          userId: String(body.userId ?? ""),
          agentId: String(body.agentId ?? ""),
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          createdAt: now,
          updatedAt: now,
        };
        threads.set(id, thread);
        messages.set(id, []);
        return json({ thread });
      }
      if (method === "POST" && path === "/api/threads/subscribe") {
        return json({ joinToken: "mock-join-token" });
      }
      if (method === "POST" && path === "/api/memories/subscribe") {
        return json({ ok: true });
      }
      const lockMatch = path.match(/^\/api\/threads\/([^/]+)\/lock$/);
      if (lockMatch) {
        const id = decodeURIComponent(lockMatch[1] ?? "");
        if (method === "POST") {
          const runId = String(body.runId ?? "");
          const token = `lock-${runId}`;
          locks.set(id, { runId, token });
          return json({
            threadId: id,
            runId,
            joinToken: token,
            backendThreadId: id,
            ttlSeconds: 30,
          });
        }
        if (method === "PATCH") {
          const current = locks.get(id);
          if (!current || current.runId !== body.runId) {
            return json({ error: "lock mismatch" }, 409);
          }
          return json({
            ttlSeconds: Number(body.ttlSeconds ?? 30),
            threadId: id,
            runId: current.runId,
            status: "renewed",
          });
        }
        if (method === "DELETE") {
          locks.delete(id);
          return json({ ok: true });
        }
      }
      const messagesMatch = path.match(/^\/api\/threads\/([^/]+)\/messages$/);
      if (messagesMatch && method === "GET") {
        const id = decodeURIComponent(messagesMatch[1] ?? "");
        return json({ messages: messages.get(id) ?? [] });
      }
      const eventsMatch = path.match(
        /^\/api\/_inspect\/threads\/([^/]+)\/(events|state)$/,
      );
      if (eventsMatch && method === "GET") {
        return json(
          eventsMatch[2] === "events"
            ? { events: [] }
            : { kind: "snapshot", state: {} },
        );
      }
      const threadMatch = path.match(/^\/api\/threads\/([^/]+)$/);
      if (threadMatch) {
        const id = decodeURIComponent(threadMatch[1] ?? "");
        const thread = threadOf(id);
        if (method === "GET") {
          if (!thread) return json({ error: "not found" }, 404);
          return json({ thread });
        }
        if (method === "PATCH") {
          if (!thread) return json({ error: "not found" }, 404);
          if (typeof body.name === "string") thread.name = body.name;
          if (typeof body.archived === "boolean")
            thread.archived = body.archived;
          thread.updatedAt = new Date().toISOString();
          return json({ thread });
        }
        if (method === "DELETE") {
          threads.delete(id);
          messages.delete(id);
          return json({ ok: true });
        }
      }
      const connectMatch = path.match(/^\/api\/threads\/([^/]+)\/connect$/);
      if (connectMatch && method === "POST") {
        return json({
          threadId: decodeURIComponent(connectMatch[1] ?? ""),
          joinToken: "mock-join-token",
          runId: "mock-run",
        });
      }
      if (method === "POST" && path === "/api/trajectories/join") {
        return json({
          trajectoryId: "mock-trajectory",
          joinToken: "mock-join-token",
        });
      }
      if (method === "GET" && path === "/api/memories")
        return json({ memories: [] });
      if (method === "POST" && path === "/api/memories") {
        return json({
          id: "mem-1",
          content: body.content ?? "",
          kind: body.kind ?? "topical",
        });
      }
      if (method === "POST" && path === "/api/memories/recall") {
        return json({ memories: [] });
      }
      const memoryMatch = path.match(/^\/api\/memories\/([^/]+)$/);
      if (memoryMatch) return json({ ok: true });
      if (method === "PUT" && path.startsWith("/connector/annotate/"))
        return json({ ok: true });
      if (path.startsWith("/api/v1/learning/"))
        return json({ error: "not found" }, 404);

      // --- OpenAI-compatible model + speech + realtime --------------------------------------
      if (method === "POST" && /\/chat\/completions$/.test(path)) {
        const completion = {
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "mock-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: provider.modelReply },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        };
        return json(completion);
      }
      if (method === "POST" && /\/responses$/.test(path)) {
        return json({
          id: "resp-mock",
          object: "response",
          status: "completed",
          output: [
            {
              type: "message",
              id: "msg-mock",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: provider.modelReply,
                  annotations: [],
                },
              ],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
        });
      }
      if (method === "POST" && path.endsWith("/audio/speech")) {
        return new Response(provider.speechBytes, {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      if (method === "POST" && path.endsWith("/realtime/calls")) {
        const sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
        return new Response(sdp, {
          status: 200,
          headers: { "content-type": "application/sdp" },
        });
      }
      if (method === "POST" && path.endsWith("/realtime/client_secrets")) {
        return json({
          value: "mock-client-secret-value",
          expires_at: Math.floor(Date.now() / 1000) + 300,
        });
      }

      // --- Browser worker -------------------------------------------------------------------
      if (method === "POST" && path === "/browse") {
        const target = String(body.url ?? "");
        return json({
          url: target,
          title: "Mock page for the browser stub",
          text: `Captured text for ${target}: the local browser stub answered with one paragraph of evidence.`,
          screenshot: "iVBORw0KGgo=",
        });
      }

      // --- Google OAuth + Gmail + Calendar --------------------------------------------------
      // The token endpoint is `https://oauth2.googleapis.com/token`; record every non-2xx-free
      // request so a scenario can tell a refused exchange from one that never arrived.
      if (method === "POST" && path === "/token") {
        return json({
          access_token: "mock-google-access-token",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if (path.startsWith("/gmail/v1/users/me/threads")) {
        if (method === "GET" && path === "/gmail/v1/users/me/threads") {
          return json({ threads: [{ id: "thread-1" }] });
        }
        const threadId = path.match(/threads\/([^/]+)$/)?.[1];
        if (method === "GET" && threadId) {
          return json({
            id: threadId,
            messages: [
              {
                id: "msg-1",
                threadId,
                labelIds: ["UNREAD"],
                internalDate: String(Date.now()),
                snippet: "Mock snippet",
                payload: {
                  mimeType: "text/plain",
                  headers: [
                    { name: "Subject", value: provider.gmailSubject },
                    { name: "From", value: "Sender <sender@example.test>" },
                    { name: "To", value: "dev@orbo.local" },
                  ],
                  body: {
                    data: Buffer.from("Mock body text").toString("base64url"),
                  },
                },
              },
            ],
          });
        }
      }
      if (method === "GET" && path === "/gmail/v1/users/me/drafts") {
        return json({ drafts: [] });
      }
      if (method === "POST" && path === "/gmail/v1/users/me/drafts") {
        const id = `draft-${drafts.size + 1}`;
        drafts.set(id, {
          id,
          threadId: "thread-1",
          raw: String(
            (body.message as { raw?: string } | undefined)?.raw ?? "",
          ),
        });
        return json({ id, message: { id: "msg-1", threadId: "thread-1" } });
      }
      const draftMatch = path.match(
        /^\/gmail\/v1\/users\/me\/drafts\/([^/]+)$/,
      );
      if (draftMatch && method === "GET") {
        const id = decodeURIComponent(draftMatch[1] ?? "");
        const draft = drafts.get(id);
        if (!draft) return json({ error: { message: "not found" } }, 404);
        return json({
          id: draft.id,
          message: { id: "msg-1", threadId: draft.threadId },
        });
      }
      if (method === "POST" && path === "/gmail/v1/users/me/drafts/send") {
        return json({ id: "sent-1", threadId: "thread-1" });
      }
      if (path.startsWith("/calendar/v3/")) {
        return json({ items: [], summary: "Mock calendar" });
      }

      // --- Twilio ---------------------------------------------------------------------------
      if (
        method === "POST" &&
        /\/2010-04-01\/Accounts\/[^/]+\/Calls\.json$/.test(path)
      ) {
        return json({ sid: provider.twilioCallSid, status: "queued" });
      }

      // --- Composio -------------------------------------------------------------------------
      if (path.startsWith("/api/v3.1/toolkits") && method === "GET") {
        return json({
          items: [
            {
              slug: "gmail",
              name: "Gmail",
              meta: {
                description: "Mock Gmail toolkit",
                logo: null,
                categories: [
                  { slug: "communications", name: "Communications" },
                ],
                tools_count: 1,
              },
              // What `connectionOf` reads to decide the app is a consent (OAuth) app rather than
              // an unsupported one the directory would hide.
              composio_managed_auth_schemes: ["OAUTH2"],
              auth_schemes: ["OAUTH2"],
              no_auth: false,
            },
          ],
          next_cursor: null,
          total_pages: 1,
          current_page: 1,
        });
      }
      if (path.startsWith("/api/v3.1/tools") && method === "GET") {
        return json({
          items: [
            {
              slug: provider.composioAction,
              name: provider.composioAction,
              description: "Mock Composio action",
              toolkit: { slug: "gmail", name: "Gmail" },
              input_parameters: { type: "object", properties: {} },
              tags: [],
              version: "1.0.0",
            },
          ],
          next_cursor: null,
          total_pages: 1,
          current_page: 1,
        });
      }
      if (path.startsWith("/api/v3.1/auth_configs") && method === "GET") {
        return json({
          items: [],
          next_cursor: null,
          total_pages: 0,
          current_page: 1,
        });
      }
      if (path.startsWith("/api/v3.1/auth_configs") && method === "POST") {
        return json({
          auth_config: {
            id: "ac_mock_1",
            auth_scheme: "OAUTH2",
            is_composio_managed: true,
            restrict_to_following_tools: ["MOCK_ACTION"],
          },
          toolkit: { slug: "gmail" },
        });
      }
      if (
        path.startsWith("/api/v3.1/") &&
        method === "POST" &&
        path.endsWith("/execute")
      ) {
        return json({
          successful: true,
          data: { ok: true, from: "composio-mock" },
          error: null,
        });
      }
      if (path.startsWith("/api/v3.1/connected_accounts") && method === "GET") {
        return json({
          items: [],
          next_cursor: null,
          total_pages: 0,
          current_page: 1,
        });
      }
      if (
        path.startsWith("/api/v3/toolkits") ||
        path.startsWith("/api/v3/tools") ||
        path.startsWith("/api/v3/auth_configs") ||
        path.startsWith("/api/v3/connected_accounts")
      ) {
        if (
          method === "GET" &&
          /\/tools\/(?:[^/]+)$/.test(path) &&
          path.includes("/tools/")
        ) {
          const slug = decodeURIComponent(path.split("/tools/")[1] ?? "");
          return json({
            slug,
            name: slug,
            description: "Mock Composio action",
            toolkit: { slug: "gmail", name: "Gmail" },
            input_parameters: { type: "object", properties: {} },
            tags: [],
            version: "1.0.0",
          });
        }
        if (method === "GET" && path.includes("/tools")) {
          return json({
            items: [
              {
                slug: provider.composioAction,
                name: provider.composioAction,
                description: "Mock Composio action",
                toolkit: { slug: "gmail", name: "Gmail" },
                input_parameters: { type: "object", properties: {} },
                tags: [],
                version: "1.0.0",
              },
            ],
            next_cursor: null,
            total_pages: 1,
            current_page: 1,
          });
        }
        if (method === "POST" && path.endsWith("/tools/execute")) {
          return json({
            successful: true,
            data: { ok: true, from: "composio-mock" },
            error: null,
          });
        }
        return json({ items: [], next_cursor: null });
      }

      return json({ error: `No mock route for ${method} ${path}` }, 404);
    },
  });

  provider.port = server.port ?? 0;
  provider.url = `http://127.0.0.1:${provider.port}`;
  return provider;
}
