import { readFileSync } from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { listenPort } from "../shared/listen-port";

/*
 * Announce the server's port to the two runtimes that serve the app through Vite, and to no other.
 *
 * The dev server and the desktop's `vite preview` serve the app on APP_PORT and proxy `/api` to the
 * server, but under bun that proxy cannot carry a WebSocket (oven-sh/bun#24127), so the app's
 * sockets address the server directly on this port. `socketUrl` reads it off `window`.
 *
 * It is deliberately kept OUT of the built HTML. In production the server serves that same HTML on
 * its own origin and answers the upgrade there, so the socket is same-origin; a baked port would
 * point it at a container port an ingress terminating TLS on 443 does not expose, which is how a
 * build-time constant broke the fleet. The dev injection is gated on `ctx.server` so it never runs
 * during `vite build`; `vite preview` serves the static build unchanged and so is handled by its
 * own middleware below.
 */
function announceServerPort(port: number): Plugin {
  const tag = `<script>window.__ORBO_WS_PORT__=${JSON.stringify(String(port))};</script>`;
  const inject = (html: string) =>
    html.includes("__ORBO_WS_PORT__")
      ? html
      : html.replace("</head>", `    ${tag}\n  </head>`);
  return {
    name: "orbo-announce-server-port",
    transformIndexHtml(html, ctx) {
      return ctx.server ? inject(html) : html;
    },
    configurePreviewServer(server) {
      const indexPath = path.resolve(__dirname, "dist", "index.html");
      server.middlewares.use((request, response, next) => {
        const requestPath = (request.url ?? "/").split("?")[0];
        // Only the SPA entry, and this middleware runs before Vite's own — so everything Vite must
        // still handle has to fall through: a non-GET, an `/api` call the proxy carries to the
        // server (extension-less GETs like `/api/bots` included), and an asset with a file
        // extension. What is left is a navigation, which gets the app shell with the port announced.
        if (
          request.method !== "GET" ||
          requestPath.startsWith("/api") ||
          /\.[^/]+$/.test(requestPath)
        ) {
          return next();
        }
        let html: string;
        try {
          html = readFileSync(indexPath, "utf8");
        } catch {
          return next();
        }
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(inject(html));
      });
    },
  };
}

/*
 * The same address and the same proxy whether this is the dev server or the preview of a build.
 *
 * `preview` is a separate config key with its own defaults, so a deployment that serves the built
 * app rather than the dev server gets no `/api` proxy unless it is repeated here. A desktop install
 * serves the build, and without this every call it makes returns the app's own HTML.
 */
const appPort = listenPort(process.env.APP_PORT, 3010);
if (!appPort.ok) {
  throw new Error(appPort.reason.replace(/^PORT /, "APP_PORT "));
}
const apiPort = listenPort(process.env.SERVER_PORT, 3001);
if (!apiPort.ok) {
  throw new Error(apiPort.reason.replace(/^PORT /, "SERVER_PORT "));
}

const serving = {
  // Both loopbacks, which is what `::` gets you: Node opens a dual-stack socket, so 127.0.0.1 and
  // ::1 both answer. Left to itself Vite binds whichever one this runtime resolves `localhost`
  // to, which is ::1 under Node and 127.0.0.1 under bun, and the other address is then refused.
  // Whoever is told the URL has no way to know which they were given.
  // Empty APP_PORT=/SERVER_PORT= is unset (compose / leftover .env), not NaN — same trap as Bot PORT.
  host: "::",
  port: appPort.port,
  strictPort: true,
  // A quick Cloudflare tunnel (`cloudflared tunnel --url http://localhost:3010`) forwards a random
  // `*.trycloudflare.com` Host header; Vite blocks unknown hosts by default. Leading dot = any
  // subdomain. Add other tunnel hosts here if a named tunnel fronts the dev server directly.
  allowedHosts: [".trycloudflare.com"],
  proxy: {
    "/api": {
      target: `http://localhost:${apiPort.port}`,
    },
  },
};

type RouteSplitGroupings = Array<
  Array<
    "component" | "pendingComponent" | "errorComponent" | "notFoundComponent"
  >
>;

const componentRouteSplit: RouteSplitGroupings = [["component"]];

export function selectedRouteSplitBehavior({
  routeId,
}: {
  routeId: string;
}): RouteSplitGroupings | undefined {
  if (routeId === "/" || routeId.startsWith("/__root")) {
    return undefined;
  }
  return componentRouteSplit;
}

export const routeCodeSplittingOptions = {
  defaultBehavior: [],
  splitBehavior: selectedRouteSplitBehavior,
};

function normalizedModuleId(id: string): string {
  return id.replaceAll("\\", "/");
}

function routeComponentSplitPath(id: string): string | undefined {
  const normalized = normalizedModuleId(id);
  const [filePath, query = ""] = normalized.split("?");
  if (new URLSearchParams(query).get("tsr-split") !== "component") {
    return undefined;
  }
  const routesMarker = "/src/routes/";
  const routesIndex = filePath.lastIndexOf(routesMarker);
  if (routesIndex === -1) {
    return undefined;
  }
  return filePath.slice(routesIndex + routesMarker.length);
}

export function selectORBOManualChunk(id: string): string | undefined {
  const routePath = routeComponentSplitPath(id);
  if (!routePath) {
    return undefined;
  }
  if (routePath === "sign.tsx") {
    return "route-sign";
  }
  if (
    routePath === "_authed.tsx" ||
    routePath === "_authed/_app.tsx" ||
    routePath.startsWith("_authed/_app/channel/")
  ) {
    return "route-chat-core";
  }
  if (routePath.startsWith("_authed/admin/")) {
    return "route-admin";
  }
  if (routePath.startsWith("_authed/settings/")) {
    return "route-settings";
  }
  if (
    routePath.startsWith("_authed/_app/") ||
    routePath === "_authed/onboarding.tsx"
  ) {
    return "route-app-secondary";
  }
  return undefined;
}

/*
 * Vite 8 builds with Rolldown, whose chunking has a property Rollup's `manualChunks` did not: a
 * captured module's dependencies are pulled into its chunk recursively, so the route-admin group
 * would absorb every vendor library the admin routes touch (megabytes that other routes also load).
 * `includeDependenciesRecursively: false` restores the old semantics — only the matched split
 * components are captured, and their dependencies go through automatic splitting — which is what
 * the pre-Vite-8 `onlyExplicitManualChunks: true` flag (a no-op under Rollup) had intended.
 *
 * One group per chunk name, each delegating to `selectORBOManualChunk` so the route → chunk
 * mapping stays in that one function. A module matches at most one name, so the groups never
 * contend; no `priority` is needed.
 */
const routeChunkNames = [
  "route-sign",
  "route-chat-core",
  "route-admin",
  "route-settings",
  "route-app-secondary",
] as const;

export const routeBuildCodeSplitting = {
  includeDependenciesRecursively: false,
  groups: routeChunkNames.map((name) => ({
    name,
    test: (id: string) => selectORBOManualChunk(id) === name,
  })),
};

export default defineConfig({
  plugins: [
    announceServerPort(apiPort.port),
    tanstackRouter({
      autoCodeSplitting: true,
      codeSplittingOptions: routeCodeSplittingOptions,
    }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: serving,
  preview: serving,
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: routeBuildCodeSplitting,
      },
    },
  },
});
