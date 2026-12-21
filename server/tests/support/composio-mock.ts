/**
 * A loopback stand-in for the Composio API, shaped like the vendor's own responses so the
 * `@composio/core` / `@composio/client` wire path is exercised end to end without a key.
 *
 * It serves exactly the endpoints `server/tests/composio-live.test.ts` calls:
 *   GET  /api/v3.1/tools            (list, filtered by toolkit_slug or tool_slugs)
 *   GET  /api/v3.1/tools/:slug      (retrieve)
 *   POST /api/v3.1/tools/execute/:slug
 *   GET  /api/v3.1/toolkits         (catalogue)
 *   GET  /api/v3.1/connected_accounts (empty: nobody is connected)
 */
export type MockComposio = {
  url: string;
  requests: { method: string; path: string; body?: string }[];
  stop(): Promise<void>;
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

const VERSION = "20250101_00";
const GMAIL_ACTION_COUNT = 60;
const TOOLKIT_COUNT = 60;
const NO_AUTH_ACTION = "HACKERNEWS_GET_USER";

type MockTool = {
  slug: string;
  name: string;
  description: string;
  toolkit: { slug: string; name: string };
  input_parameters: Record<string, unknown>;
  tags: string[];
  version: string;
  no_auth?: boolean;
};

function gmailTools(): MockTool[] {
  return Array.from({ length: GMAIL_ACTION_COUNT }, (_, index) => {
    const tags = index < 20 ? ["readOnlyHint"] : ["destructiveHint"];
    const slug = `GMAIL_ACTION_${String(index + 1).padStart(2, "0")}`;
    return {
      slug,
      name: slug,
      description: `Mock Gmail action ${index + 1}`,
      toolkit: { slug: "gmail", name: "Gmail" },
      input_parameters: { type: "object", properties: {} },
      tags,
      version: VERSION,
    };
  });
}

const HACKERNEWS_TOOL: MockTool = {
  slug: NO_AUTH_ACTION,
  name: NO_AUTH_ACTION,
  description: "Mock no-auth Hacker News lookup",
  toolkit: { slug: "hackernews", name: "Hacker News" },
  input_parameters: { type: "object", properties: {} },
  tags: ["readOnlyHint"],
  version: VERSION,
  no_auth: true,
};

function toolkits() {
  return Array.from({ length: TOOLKIT_COUNT }, (_, index) => {
    const slug = index === 0 ? "gmail" : `mock-app-${index}`;
    return {
      slug,
      name: index === 0 ? "Gmail" : `Mock App ${index}`,
      meta: {
        description: index === 0 ? "Mock Gmail toolkit" : `Mock app ${index}`,
        logo: null,
        categories: [{ id: "communications", name: "Communications" }],
        tools_count: index === 0 ? GMAIL_ACTION_COUNT : 1,
        triggers_count: 0,
      },
      no_auth: false,
      auth_schemes: ["OAUTH2"],
      composio_managed_auth_schemes: ["OAUTH2"],
    };
  });
}

export function startMockComposio(): MockComposio {
  const requests: { method: string; path: string; body?: string }[] = [];
  const gmail = gmailTools();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();
      const body =
        method === "GET" || method === "HEAD"
          ? undefined
          : await request.text().catch(() => "");
      requests.push({ method, path: path + url.search, body });

      if (method === "GET" && path === "/api/v3.1/tools") {
        const toolSlugs = url.searchParams.get("tool_slugs");
        const toolkitSlug = url.searchParams.get("toolkit_slug");
        const limit = Number(url.searchParams.get("limit") ?? "0") || undefined;
        let items: MockTool[];
        if (toolSlugs) {
          const wanted = new Set(toolSlugs.split(","));
          items = [HACKERNEWS_TOOL, ...gmail].filter((tool) =>
            wanted.has(tool.slug),
          );
        } else if (toolkitSlug === "hackernews") {
          items = [HACKERNEWS_TOOL];
        } else if (toolkitSlug === "gmail") {
          items = gmail;
        } else {
          items = [];
        }
        if (limit !== undefined) items = items.slice(0, limit);
        return json({
          items,
          next_cursor: null,
          total_pages: 1,
          current_page: 1,
        });
      }

      const retrieve = path.match(/^\/api\/v3\.1\/tools\/([^/]+)$/);
      if (method === "GET" && retrieve) {
        const slug = decodeURIComponent(retrieve[1] ?? "");
        const tool =
          slug === NO_AUTH_ACTION
            ? HACKERNEWS_TOOL
            : gmail.find((candidate) => candidate.slug === slug);
        return tool
          ? json(tool)
          : json({ error: { message: "not found" } }, 404);
      }

      const execute = path.match(/^\/api\/v3\.1\/tools\/execute\/([^/]+)$/);
      if (method === "POST" && execute) {
        const slug = decodeURIComponent(execute[1] ?? "");
        if (slug === NO_AUTH_ACTION) {
          // The vendor's reported failure: HTTP 200, successful: false.
          return json({
            data: {},
            error: "no such Hacker News user",
            successful: false,
            log_id: "log_mock_1",
          });
        }
        return json(
          {
            error: {
              code: "TOOL_EXECUTION_ERROR",
              message:
                "No connected account found for user orbo-live-test-nobody",
            },
          },
          400,
        );
      }

      if (method === "GET" && path === "/api/v3.1/toolkits") {
        return json({
          items: toolkits(),
          next_cursor: null,
          total_pages: 1,
          current_page: 1,
        });
      }

      if (method === "GET" && path === "/api/v3.1/connected_accounts") {
        return json({
          items: [],
          next_cursor: null,
          total_pages: 0,
          current_page: 1,
        });
      }

      return json(
        { error: { message: `No mock route for ${method} ${path}` } },
        404,
      );
    },
  });

  return {
    url: `http://127.0.0.1:${server.port ?? 0}`,
    requests,
    async stop() {
      server.stop(true);
    },
  };
}
