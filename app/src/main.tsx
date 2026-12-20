import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppErrorBoundary } from "./components/app-error-boundary";
import { onSessionExpired } from "./lib/auth/session-expiry";
import { restoreLocale } from "./lib/i18n";
import { installClientReports } from "./lib/telemetry/log-buffer";
import { queryClient } from "./query-client";
import { router } from "./router";
import "@/lib/client-runtime/styles.css";
import "./styles.css";

/*
 * What a dead session does, registered here because it needs both singletons and neither may import
 * the other's side of the graph (see `lib/auth/session-expiry`). Like the sign-out flow, the cache
 * is cleared before the redirect: nothing in it outlives the session it was fetched under.
 */
onSessionExpired(() => {
  queryClient.clear();
  return router.navigate({ to: "/sign" });
});

// G46: uncaught errors, unhandled rejections and a stalled main thread become crash/ANR reports
// the ingest endpoint keeps; a spool that survives a reload is flushed on the next visit.
installClientReports();

// G44: the locale picked on the settings page survives a reload; English is the default.
restoreLocale();

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("ORBO could not find the application root element.");
}

createRoot(rootElement).render(
  <StrictMode>
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} context={{ queryClient }} />
      </QueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
