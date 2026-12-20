import { createFileRoute, Outlet } from "@tanstack/react-router";
import { AppSidebar } from "@/components/app-sidebar/app-sidebar";
import { SidebarShell } from "@/components/layout/sidebar-shell";

export const Route = createFileRoute("/_authed/_app")({
  component: RouteComponent,
});

function RouteComponent() {
  return (
    // One viewport, never scrolls: panes scroll inside it. A growable shell lets the transcript's
    // scroller size against the page, grow it, and grow again.
    <SidebarShell className="h-svh overflow-hidden" width="340px">
      {/*
       * G45: the first tab stop on every app screen is a way past the sidebar to the main pane,
       * so a keyboard user does not tab through every channel row to reach the composer.
       */}
      <a
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[60] focus:rounded focus:bg-background focus:px-3 focus:py-1.5 focus:text-sm focus:shadow"
        href="#orbo-main"
      >
        Skip to main content
      </a>
      <AppSidebar />
      <main
        className="flex-1 flex flex-col min-h-0 overflow-hidden"
        id="orbo-main"
        tabIndex={-1}
      >
        <Outlet />
      </main>
    </SidebarShell>
  );
}
